// 「终端」页的浏览器侧：每个标签一个 HostTerminalView（xterm + 一条 WS），由页面级单例
// HostTerminalWorkspace 持有。React 页面只负责画标签栏/选择器，终端 DOM 由这里命令式
// 管理——切到 dashboard 其它页面时只把终端节点摘下来，xterm 与 WS 都不销毁，切回来是
// 零成本的重新挂载，不重连、不重放。
//
// 性能取向（对标 Ghostty 这类 GPU 终端）：
//  - 渲染：xterm.js 6 + WebGL。软件 GL（SwiftShader / llvmpipe）下 WebGL 反而比 DOM 慢
//    （实测 TUI 重绘吞吐 20 vs 50 MB/s），自动退回 DOM；浏览器 WebGL 上下文有上限，
//    只给最近用过的几个标签留 GPU 渲染器。
//  - 传输：下行二进制帧直接 term.write(Uint8Array)（xterm 自己解码 UTF-8），上行按键
//    TextEncoder 成字节发二进制帧，都不经 JSON。
//  - 流控：write 回调确认消化后才 ack（见 host-terminal-protocol.ts），后台标签页
//    上报 hidden，不拖住服务端 PTY。

import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { WEB_TERMINAL_APPEARANCE } from '../../core/web-terminal-appearance.js';
import {
  HOST_TERMINAL_ACK_BYTES,
  HOST_TERMINAL_API,
  clampTerminalSize,
  hostTerminalTargetKey,
  hostTerminalWsPath,
  parseServerControl,
  parseHostTerminalTarget,
  type HostTerminalClientControl,
  type HostTerminalInfo,
  type HostTerminalTarget,
  type HostTerminalTargets,
} from '../host-terminal-protocol.js';
import { controlCsrfHeaders } from './control-csrf.js';
import { ctrlChord, hostTerminalKeyBytes, type HostTerminalKey } from './host-terminal-keys.js';

export type { HostTerminalKey } from './host-terminal-keys.js';
import { copyText } from './clipboard.js';
import { decodeTerminalClipboard } from './host-terminal-clipboard.js';
import { DEFAULT_TERMINAL_TAIL_LINES, extractXtermTailText } from './host-terminal-tail.js';
import { toast } from './toast.js';
import { t } from './ui.js';

export type HostTerminalStatus = 'starting' | 'connecting' | 'open' | 'reconnecting' | 'disconnected' | 'exited' | 'failed';
export type RendererMode = 'webgl' | 'dom';

const FONT_SIZE_KEY = 'botmux.terminal.fontSize';
const RENDERER_KEY = 'botmux.terminal.renderer';
const DEFAULT_FONT_SIZE = 13;
const INITIAL_RECONNECT_DELAY_MS = 400;
const MAX_RECONNECT_DELAY_MS = 5_000;
/** 同时持有 WebGL 渲染器的标签数（浏览器活跃 WebGL 上下文通常上限 16，给页面其它部分留余量）。 */
const MAX_WEBGL_VIEWS = 4;
const ACK_IDLE_MS = 40;
const RESIZE_SEND_MS = 60;
/**
 * 关闭确认的最长等待：close 是本机/隧道内的控制 POST，正常毫秒级返回。超过这个时间
 * 仍没有 ok 确认、也没有 WS exit，就按「未确认」处理——释放关闭锁、保留标签、让用户
 * 重试（服务端空闲回收兜底），避免悬挂请求把标签永久锁在 closing。
 */
const CLOSE_CONFIRM_TIMEOUT_MS = 10_000;
/** 权限提示可能被长期搁置；超时只提供手动兜底，原 Promise 的迟到结果仍会被观察。 */
const CLIPBOARD_WRITE_TIMEOUT_MS = 4_000;

const FONT_FAMILY = [
  '"JetBrains Mono"', '"SF Mono"', 'Menlo', 'Monaco', '"Cascadia Mono"', 'Consolas',
  '"DejaVu Sans Mono"', '"Noto Sans Mono CJK SC"', '"PingFang SC"', '"Microsoft YaHei"', 'monospace',
].join(', ');

// The host terminal retains its bright ANSI palette and cursor accent.
const { theme } = WEB_TERMINAL_APPEARANCE;
const THEME = {
  ...theme,
  cursorAccent: theme.background,
  brightBlack: '#414868',
  brightRed: theme.red,
  brightGreen: theme.green,
  brightYellow: theme.yellow,
  brightBlue: theme.blue,
  brightMagenta: theme.magenta,
  brightCyan: theme.cyan,
  brightWhite: '#c0caf5',
};

const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
/** 触屏设备（手机 / 平板）：页面切沉浸布局、显示快捷键行、接管触摸滚动与第三方输入法。 */
export const IS_TOUCH = typeof window !== 'undefined'
  && ('ontouchstart' in window || (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0));

let gpuVerdict: boolean | null = null;

/** WebGL2 可用且不是软件光栅化。结果缓存：探测要建一个 GL 上下文。 */
export function hardwareWebglAvailable(): boolean {
  if (gpuVerdict !== null) return gpuVerdict;
  gpuVerdict = false;
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2');
    if (gl) {
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      const renderer = String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? '');
      gpuVerdict = !/swiftshader|llvmpipe|softpipe|software|basic render/i.test(renderer);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
  } catch { /* no WebGL */ }
  return gpuVerdict;
}

export function preferredRenderer(): RendererMode {
  let forced: string | null = null;
  try { forced = localStorage.getItem(RENDERER_KEY); } catch { /* private mode */ }
  if (forced === 'dom') return 'dom';
  if (forced === 'webgl') return 'webgl';
  return hardwareWebglAvailable() ? 'webgl' : 'dom';
}

function readFontSize(): number {
  try {
    const v = Number(localStorage.getItem(FONT_SIZE_KEY));
    if (Number.isFinite(v) && v >= 8 && v <= 32) return v;
  } catch { /* private mode */ }
  return DEFAULT_FONT_SIZE;
}

function wsUrl(id: string): string {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${location.host}${hostTerminalWsPath(id)}`;
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(path, init);
  const body = await r.json().catch(() => ({})) as { ok?: boolean; error?: string } & T;
  if (!r.ok || body.ok === false) throw new Error(body.error || `HTTP ${r.status}`);
  return body;
}

async function readHostTerminalInventory(): Promise<HostTerminalInfo[]> {
  const body = await api<{ terminals?: HostTerminalInfo[] }>(HOST_TERMINAL_API);
  if (!Array.isArray(body.terminals) || !body.terminals.every(row =>
    typeof row?.id === 'string' && row.id.length > 0 && parseHostTerminalTarget(row.target))) {
    throw new Error('invalid_terminal_inventory');
  }
  return body.terminals;
}

async function settleClipboardWrite(operation: Promise<boolean>): Promise<boolean> {
  let timer: number | null = null;
  const timeout = new Promise<boolean>(resolve => {
    timer = window.setTimeout(() => resolve(false), CLIPBOARD_WRITE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([operation, timeout]);
  } finally {
    if (timer !== null) window.clearTimeout(timer);
  }
}
const encoder = new TextEncoder();
const EMPTY_BYTES = new Uint8Array(0);

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + 0x8000, bytes.length)));
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/**
 * 用到的 xterm 内部服务（`terminal._core`）。xterm 自己的 WebGL 插件也这样取内部对象；
 * 这两处都做了缺失时的退路。
 */
interface XtermCore {
  coreService?: { onUserInput?: (cb: () => void) => unknown };
  coreMouseService?: {
    triggerMouseEvent?: (e: {
      col: number; row: number; x: number; y: number; button: number; action: number;
      ctrl: boolean; alt: boolean; shift: boolean;
    }) => boolean;
  };
}
let viewSeq = 0;

export class HostTerminalView {
  /** 页面内稳定的标签 id（服务端 id 要等创建请求回来才有）。 */
  readonly uid = `t${++viewSeq}`;
  /** 目标键：同一个 tmux/herdr session 只开一个标签。 */
  readonly key: string;
  readonly element: HTMLDivElement;
  readonly term: Terminal;
  info: HostTerminalInfo | null = null;
  status: HostTerminalStatus = 'starting';
  /** 当前断线周期内已发起的重连尝试次数；恢复 open 或退出后清零。 */
  reconnectAttempt = 0;
  exitCode: number | null = null;
  error: string | null = null;
  /** 程序通过 OSC 0/2 设置的标题（shell 提示符常会带 cwd）。 */
  title = '';
  renderer: RendererMode = 'dom';

  private fit = new FitAddon();
  private webgl: WebglAddon | null = null;
  private ws: WebSocket | null = null;
  private jsonFrames = false;
  private opened = false;
  private active = false;
  private disposed = false;
  private processed = 0;
  /** 下一个二进制帧是服务端的重同步重放。 */
  private replayNext = false;
  /** 正在解析的重放帧数：期间 xterm 对历史终端查询的自动应答一律丢弃。 */
  private replaying = 0;
  /** hello 已按服务端网格摆好，等紧随的重放帧解析完再决定接管还是跟随。 */
  private claimAfterReplay = false;
  /** xterm 内部服务（区分用户输入 / 自动应答、按协商格式编码鼠标事件）；拿不到时为 undefined。 */
  private core: XtermCore | undefined;
  /** xterm 刚报告了一次用户输入，紧随其后的 onData 是用户字节而不是自动应答。 */
  private userInputPending = false;
  /**
   * 服务端指定的主控端：只有它把 xterm 的自动应答发给程序（多端都回会被当成输入）。
   * 和网格一样按输出流顺序生效（见 onmessage 的 role），未确认前不应答。
   */
  private owner = false;
  private ackTimer: number | null = null;
  private resizeTimer: number | null = null;
  private fitFrame: number | null = null;
  private reconnectTimer: number | null = null;
  private reconnectDelay = INITIAL_RECONNECT_DELAY_MS;
  /** 每次发起重连 / 成功连接 / 退出 / 销毁时递增，丢弃旧异步重连探测的迟到结果。 */
  private reconnectSeq = 0;
  /** PTY 当前的真实尺寸（hello / 别的端接管时服务端推来；本端接管时乐观更新）。 */
  private serverSize: { cols: number; rows: number } | null = null;
  /** 别的端在用：本地 xterm 跟随它的网格显示，不按自己的容器折行。 */
  private following = false;
  private fixedGridFollow = true;
  private fixedGridHeight = 0;
  private fixedGridViewportHeight = 0;
  /** 每次重连 +1：旧连接排队中的输出解析完后不能给新连接回 ack（新连接的计数是另一批字节）。 */
  private connGen = 0;
  /** xterm 正在解析的输出属于哪一代连接（按写入队列推进）。 */
  private parseGen = 0;
  /** 快捷键行的粘滞 Ctrl：下一个敲进来的字符变成控制字符。 */
  ctrlArmed = false;
  private touchY: number | null = null;
  private touchX = 0;
  private touchCarry = 0;
  /** fixed 网格的 touch 先区分手势：无移动 touchend 才是点按接管。 */
  private touchTapEligible = false;
  /**
   * 下一段 xterm 合成输入来自手势（边界交还的 wheel / touchScroll），而非真实键盘。
   * 这类导航字节（鼠标上报或合成方向键）不得触发 fixedGridFollow 回底。在事件任务内
   * 置位、任务结束后用 macrotask 复位，覆盖 xterm 同步产出的 onData。
   */
  private gestureNavigation = false;
  private gestureNavReset: number | null = null;
  private resizeObserver: ResizeObserver;
  private clipboardRequest = 0;
  /** 最新一次有效 OSC / 显式按钮点击希望留在系统剪贴板里的文本。 */
  private clipboardText = '';
  /** 每个连接代次最多一个补写循环；token 也让重连后的旧循环失效。 */
  private clipboardRepair: object | null = null;

  constructor(
    readonly target: HostTerminalTarget,
    private readonly onChange: () => void,
    private readonly onFocusRequest: (view: HostTerminalView) => void,
  ) {
    this.key = hostTerminalTargetKey(target);
    this.element = document.createElement('div');
    this.element.className = 'host-terminal-view';
    this.term = new Terminal({
      allowProposedApi: true,
      fontFamily: FONT_FAMILY,
      fontSize: readFontSize(),
      // 触屏上不闪：省电，也少一路重绘。
      cursorBlink: !IS_TOUCH,
      scrollback: 10_000,
      smoothScrollDuration: 0,
      fastScrollSensitivity: 5,
      drawBoldTextInBrightColors: true,
      minimumContrastRatio: WEB_TERMINAL_APPEARANCE.minimumContrastRatio,
      // 右键交给终端里的程序（herdr / tmux 的右键菜单），不让 xterm 顺手选词。
      rightClickSelectsWord: false,
      theme: THEME,
    });
    this.term.loadAddon(this.fit);
    const unicode = new Unicode11Addon();
    this.term.loadAddon(unicode);
    this.term.unicode.activeVersion = '11';
    this.term.loadAddon(new WebLinksAddon((event, uri) => {
      event.preventDefault();
      window.open(uri, '_blank', 'noopener,noreferrer');
    }));
    this.term.parser.registerOscHandler(52, data => {
      if (this.canCopyFromTerminal()) {
        const text = decodeTerminalClipboard(data);
        if (text) void this.copyFromTerminal(text);
      }
      // Clipboard permission prompts must not stall xterm parsing / PTY acks.
      return true;
    });
    // onData 同时承载两种字节：用户输入（按键 / 粘贴 / 鼠标上报）和 xterm 对程序查询
    // （DA / DSR / OSC 颜色…）的自动应答。后者不能接管尺寸、不能吃掉粘滞 Ctrl——否则一个
    // 只是在旁观的浏览器会因为程序发了个查询就把 PTY 尺寸抢走。xterm 只在内部 coreService
    // 上区分两者（onUserInput 紧挨着用户输入的 onData 之前同步触发）；拿不到时退回全按输入处理。
    const core = (this.term as unknown as { _core?: XtermCore })._core;
    this.core = core;
    const onUserInput = core?.coreService?.onUserInput;
    const canTellReplies = typeof onUserInput === 'function';
    if (canTellReplies) onUserInput.call(core!.coreService, () => { this.userInputPending = true; });
    this.term.onData(data => {
      const fromUser = canTellReplies ? this.userInputPending : true;
      this.userInputPending = false;
      // 重放解析期间只丢自动应答；用户这时敲的键（含 Ctrl-C）照常发。分不清时只好全丢。
      if (this.replaying > 0 && (!canTellReplies || !fromUser)) return;
      if (!fromUser) {
        // 焦点上报（?1004 打开时的 CSI I / CSI O）是本端自己的事实，不是对查询的应答：每端
        // 都照实上报，不按主控去重，也不转移主控。
        if (data === '\x1b[I' || data === '\x1b[O') {
          this.sendControl({ t: 'reply', data });
          return;
        }
        // 自动应答单独走 reply 控制帧：服务端照写进 PTY，但不当成输入去转移主控。重连后还在
        // 解析旧连接遗留输出时产生的应答属于旧连接，丢弃。
        if (this.owner && this.parseGen === this.connGen) this.sendControl({ t: 'reply', data });
        return;
      }
      if (this.ctrlArmed && data.length === 1) {
        const chord = ctrlChord(data);
        this.ctrlArmed = false;
        this.onChange();
        if (chord) data = chord;
      }
      this.sendInput(data);
    });
    // onBinary 只来自用户（X10 编码的鼠标上报），重放期间也照常发。
    this.term.onBinary(data => {
      if (!this.info?.fixedSize) this.claimSize(true);
      const bytes = new Uint8Array(data.length);
      for (let i = 0; i < data.length; i++) bytes[i] = data.charCodeAt(i) & 0xff;
      this.sendBytes(bytes);
    });
    this.term.onTitleChange(title => { this.title = title; this.onChange(); });
    this.term.attachCustomKeyEventHandler(ev => this.handleKey(ev));
    this.resizeObserver = new ResizeObserver(() => this.scheduleFit());
    this.element.addEventListener('scroll', () => {
      const height = this.element.scrollHeight;
      const viewport = this.element.clientHeight;
      const resized = height !== this.fixedGridHeight || viewport !== this.fixedGridViewportHeight;
      this.fixedGridHeight = height;
      this.fixedGridViewportHeight = viewport;
      // Font/viewport reflow is not a request to read older output. Keep the existing follow intent.
      if (resized && this.info?.fixedSize) {
        this.followFixedGridBottom();
        return;
      }
      this.fixedGridFollow = this.element.scrollHeight - this.element.clientHeight - this.element.scrollTop <= 2;
    });
    // 固定原生网格超高时，滚轮优先滚外层容器。xterm 在鼠标模式（?1002/?1006）下会把
    // wheel 编码成鼠标上报发给 PTY 并 preventDefault，外层收不到滚动——真实滚轮回看失效。
    // 在捕获阶段、xterm 之前分流，但只在主轴滚动位置确实变化时才消费：到边界 / 网格放得下
    // 时放行给 xterm/TUI（继续滚菜单），Ctrl/Cmd+wheel 一律放行（浏览器缩放 / 捏合）。
    this.element.addEventListener('wheel', (e) => {
      if (!this.info?.fixedSize) return;
      // Ctrl/Cmd+wheel 是浏览器缩放 / 触控板捏合：阻止事件继续进入 xterm（否则 xterm
      // 会 preventDefault 吃掉缩放），但绝不调用 preventDefault，保留浏览器默认缩放。
      if (e.ctrlKey || e.metaKey) {
        e.stopPropagation();
        return;
      }
      const el = this.element;
      let dy = e.deltaY;
      let dx = e.deltaX;
      if (e.deltaMode === 1) {
        const line = this.fixedLineHeight();
        dy *= line;
        dx *= line;
      } else if (e.deltaMode === 2) {
        dy *= el.clientHeight;
        dx *= el.clientWidth;
      }
      const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
      const maxLeft = Math.max(0, el.scrollWidth - el.clientWidth);
      const nextTop = Math.min(maxTop, Math.max(0, el.scrollTop + dy));
      const nextLeft = Math.min(maxLeft, Math.max(0, el.scrollLeft + dx));
      const movedY = nextTop !== el.scrollTop;
      const movedX = nextLeft !== el.scrollLeft;
      if (!movedY && !movedX) {
        // 两轴都到边界 / 无溢出：交还 xterm。它可能合成鼠标上报或 ESC[A/B 方向键，
        // 这些都是手势导航，标记来源以免 sendInput 把外层拉回底部。
        this.markGestureNavigation();
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      if (movedY) el.scrollTop = nextTop;
      if (movedX) el.scrollLeft = nextLeft;
    }, { capture: true, passive: false });
    // 鼠标点按立即接管；touch 先等手势分类，避免滚动前的 pointerdown 缩小真实窗口。
    this.element.addEventListener('pointerdown', (event) => {
      if (this.info?.fixedSize && event.pointerType === 'touch') {
        this.touchTapEligible = true;
        return;
      }
      this.claimSize();
    }, { capture: true, passive: true });
    // 浏览器右键菜单会盖住终端程序自己的右键菜单（herdr / tmux 开了鼠标时右键是给它们的），
    // 手机长按也会弹系统菜单。默认屏蔽；按住 Shift 右键仍是浏览器菜单（复制 / 检查等逃生口）。
    this.element.addEventListener('contextmenu', (e) => {
      if (!(e as MouseEvent).shiftKey) e.preventDefault();
    });
    if (IS_TOUCH) this.installTouchSupport();
  }

  /**
   * 标记当前事件任务内 xterm 合成的输入来自手势导航（边界交还的 wheel / touchScroll）。
   * xterm 在同一事件派发内同步产出 onData，故用 macrotask 在任务结束后复位即可。
   */
  private markGestureNavigation(): void {
    this.gestureNavigation = true;
    if (this.gestureNavReset !== null) clearTimeout(this.gestureNavReset);
    this.gestureNavReset = window.setTimeout(() => {
      this.gestureNavigation = false;
      this.gestureNavReset = null;
    }, 0);
  }

  /**
   * 真实鼠标上报序列：X10/常规跟踪为 ESC[M + 3 字节，SGR/URXVT 为 ESC[< … M/m。
   * 普通点击 / 移动 / 滚轮由 xterm 从真实鼠标事件编码，键盘（含方向键）不会以此开头。
   * 注意边界 wheel 在无鼠标协议的 alternate buffer 下会被合成成 ESC[A/B，那种来源
   * 由 gestureNavigation 标记覆盖，单靠前缀无法识别。
   */
  private static isMouseReport(data: string): boolean {
    return data.startsWith('\x1b[M') || data.startsWith('\x1b[<');
  }

  /** 用户输入：先接管尺寸再发字节（同一条 WS 上保序，PTY 先变尺寸再收到按键）。 */
  private sendInput(data: string): void {
    // 只有真实键盘输入才恢复实时底部。两类非键盘来源都不能把用户正在回看的外层网格
    // 拉回底部：① 手势在边界交还后由 xterm 合成的导航（gestureNavigation，可能是
    // 鼠标字节或 ESC[A/B）；② 真实鼠标点击 / 移动上报（isMouseReport）。
    const navigating = this.gestureNavigation || HostTerminalView.isMouseReport(data);
    if (!navigating) {
      this.fixedGridFollow = true;
      this.followFixedGridBottom();
    }
    if (!this.info?.fixedSize || !navigating) this.claimSize(true);
    this.sendBytes(encoder.encode(data));
  }

  /** 快捷键行。 */
  /**
   * 快捷键行。走 xterm 的用户输入路径（和真键盘、输入法补丁一样）：翻看历史时按键会照常
   * 滚回底部（scrollOnUserInput），再经 onData 走接管尺寸 / 粘滞 Ctrl / 发送。
   */
  sendKey(key: HostTerminalKey): void {
    this.term.input(hostTerminalKeyBytes(key, this.term.modes.applicationCursorKeysMode), true);
  }

  toggleCtrl(): void {
    this.ctrlArmed = !this.ctrlArmed;
    this.onChange();
  }

  focus(): void { this.term.focus(); }

  /** 提取终端缓冲末尾最近 N 行可读文本（去除 ANSI 与末尾空行）。 */
  getTailText(maxLines: number = DEFAULT_TERMINAL_TAIL_LINES): string {
    return extractXtermTailText(this.term, maxLines);
  }

  /**
   * 立即发起重连：清除等待中的重连定时器、重置退避延迟并立刻探测重连。
   * 仅在 `reconnecting` / `disconnected` 状态下生效。
   */
  reconnectNow(): boolean {
    if (this.disposed || !this.info) return false;
    if (this.status !== 'reconnecting' && this.status !== 'disconnected') return false;
    this.clearReconnectTimer();
    this.reconnectDelay = INITIAL_RECONNECT_DELAY_MS;
    const staleWs = this.ws;
    if (staleWs && staleWs.readyState !== WebSocket.OPEN) {
      this.ws = null;
      staleWs.onopen = null;
      staleWs.onmessage = null;
      staleWs.onclose = null;
      try { staleWs.close(); } catch { /* ignore */ }
    }
    this.status = 'reconnecting';
    void this.reconnect();
    return true;
  }

  private canCopyFromTerminal(): boolean {
    return !this.disposed && this.active && this.element.isConnected && this.owner
      && this.replaying === 0 && this.parseGen === this.connGen
      && this.ws?.readyState === WebSocket.OPEN && !document.hidden && document.hasFocus();
  }

  private clipboardViewCurrent(generation: number): boolean {
    return generation === this.connGen && this.canCopyFromTerminal();
  }

  private clipboardCurrent(generation: number, request: number): boolean {
    return request === this.clipboardRequest && this.clipboardViewCurrent(generation);
  }

  /**
   * 观察真实复制操作的完成，而不是只观察超时包装：旧写入迟到成功后会覆盖新文本，
   * 必须补写最新意图；请求序号本身无法撤销已经发生的系统剪贴板副作用。
   */
  private writeClipboard(text: string, manual: boolean, generation: number, request: number): Promise<boolean> {
    const operation = (async (): Promise<boolean> => {
      try {
        // Automatic requests use the async API only: an unfocused temporary
        // textarea can steal focus / dismiss the mobile keyboard. The explicit
        // button may use the existing legacy / manual-copy fallback.
        if (manual) return await copyText(text, t('terminal.clipboard.manual'), this.element);
        if (!navigator.clipboard?.writeText) return false;
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        return false;
      }
    })();
    void operation.then(copied => {
      if (copied && !this.disposed && generation === this.connGen && request !== this.clipboardRequest) {
        this.repairClipboard(generation);
      }
    });
    return manual ? operation : settleClipboardWrite(operation);
  }

  /** 旧写入完成后补写最新文本；循环期间到达的新意图也会接续收敛。 */
  private repairClipboard(generation: number): void {
    if (this.disposed || generation !== this.connGen || this.clipboardRepair) return;
    const token = {};
    this.clipboardRepair = token;
    void (async () => {
      try {
        while (!this.disposed && generation === this.connGen && this.clipboardRepair === token) {
          const request = this.clipboardRequest;
          const text = this.clipboardText;
          const copied = await this.writeClipboard(text, false, generation, request);
          if (this.disposed || generation !== this.connGen || this.clipboardRepair !== token) return;
          if (request !== this.clipboardRequest) continue;
          if (!copied && this.canCopyFromTerminal()) this.offerClipboardCopy(text, generation);
          return;
        }
      } finally {
        if (this.clipboardRepair === token) this.clipboardRepair = null;
      }
    })();
  }

  private offerClipboardCopy(text: string, generation: number): void {
    toast(t('terminal.clipboard.request', { count: [...text].length }), {
      duration: 15_000,
      action: {
        label: t('terminal.clipboard.copy'),
        onClick: () => {
          // 显式点击是最新的用户意图：同连接旧按钮仍复制自己捕获的文本；
          // 重连、dispose、后台或旁观状态仍使按钮失效。
          if (!this.clipboardViewCurrent(generation)) return;
          const request = ++this.clipboardRequest;
          this.clipboardText = text;
          void this.writeClipboard(text, true, generation, request).then(ok => {
            if (!this.clipboardCurrent(generation, request)) return;
            this.term.focus();
            toast(t(ok ? 'terminal.clipboard.copied' : 'terminal.clipboard.failed'), {
              kind: ok ? 'success' : 'error',
            });
          });
        },
      },
    });
  }

  private async copyFromTerminal(text: string): Promise<void> {
    const generation = this.connGen;
    const request = ++this.clipboardRequest;
    this.clipboardText = text;
    const copied = await this.writeClipboard(text, false, generation, request);
    if (!this.clipboardCurrent(generation, request)) return;
    if (copied) {
      toast(t('terminal.clipboard.copied'), { kind: 'success' });
      return;
    }
    this.offerClipboardCopy(text, generation);
  }

  /**
   * 触屏补丁：
   *  - 单指上下拖动滚动（xterm 6 自己不处理触摸，合成的 WheelEvent 也不认）。按桌面滚轮
   *    的同一套语义自己分流：程序开了鼠标上报（tmux / herdr）→ 发 SGR 滚轮；备用屏没开鼠标
   *    （less / man）→ 方向键；普通屏 → 本地回滚。
   *  - iOS 第三方输入法（豆包 / 微信）的「keyCode 229 + insertText、无 composition 事件」
   *    死路径与语音纠错的多次删除，xterm 会吞字 / 只删一个——沿用会话终端页（worker.ts）
   *    基于真机事件轨迹的修法：只接管这两条路径，其余交给 xterm。上游 xterm.js #5835/#5836。
   */
  private installTouchSupport(): void {
    const el = this.element;
    el.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) { this.touchY = null; this.touchTapEligible = false; return; }
      this.touchTapEligible = this.info?.fixedSize === true;
      this.touchY = e.touches[0].clientY;
      this.touchX = e.touches[0].clientX;
      this.touchCarry = 0;
    }, { passive: true });
    el.addEventListener('touchmove', (e) => {
      if (this.touchY === null || e.touches.length !== 1) return;
      const t = e.touches[0];
      const dy = this.touchY - t.clientY;
      const dx = this.touchX - t.clientX;
      if (this.info?.fixedSize && (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01)) {
        this.touchTapEligible = false;
        // 也取消 pointerdown / 首帧适配留下的尾随请求，不能让它在手势途中改窗。
        if (this.resizeTimer !== null) { clearTimeout(this.resizeTimer); this.resizeTimer = null; }
      }
      this.touchY = t.clientY;
      this.touchX = t.clientX;
      // 固定原生网格：按实际位移同时分流横 / 纵轴（自然对角手势带纵向漂移也能横向平移）。
      // 任一轴的钳制位置确实变化就消费；两轴都到边界 / 无溢出则不消费，落到下面的
      // touchScroll 把纵向手势交还 TUI。
      if (this.info?.fixedSize) {
        const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
        const maxLeft = Math.max(0, el.scrollWidth - el.clientWidth);
        const nextTop = Math.min(maxTop, Math.max(0, el.scrollTop + dy));
        const nextLeft = Math.min(maxLeft, Math.max(0, el.scrollLeft + dx));
        const movedY = nextTop !== el.scrollTop;
        const movedX = nextLeft !== el.scrollLeft;
        if (movedY || movedX) {
          e.preventDefault();
          if (movedY) el.scrollTop = nextTop;
          if (movedX) el.scrollLeft = nextLeft;
          return;
        }
      }
      if (Math.abs(dy) < 0.01) return;
      e.preventDefault();
      // 按行累积：小数位移也计入 touchCarry（不能在 1px 阈值处丢弃并推进基准），
      // 凑够一行再换算成滚轮，避免慢速亚像素滑动完全无响应。
      const cell = Math.max(8, this.element.clientHeight / Math.max(1, this.term.rows));
      this.touchCarry += dy;
      const lines = Math.trunc(this.touchCarry / cell);
      if (!lines) return;
      this.touchCarry -= lines * cell;
      this.markGestureNavigation();
      this.touchScroll(lines, this.touchX, t.clientY);
    }, { passive: false });
    el.addEventListener('touchend', () => {
      const tap = this.touchTapEligible;
      this.touchTapEligible = false;
      this.touchY = null;
      // 无移动的真实点按仍然接管；滚动过则绝不补发这次 claim。
      if (tap && this.info?.fixedSize) this.claimSize();
    }, { passive: true });
    el.addEventListener('touchcancel', () => { this.touchTapEligible = false; this.touchY = null; }, { passive: true });
  }

  /** lines > 0：手指上推、看更新的内容；< 0：下拉看历史。 */
  private touchScroll(lines: number, clientX: number, clientY: number): void {
    const older = lines < 0;
    const n = Math.min(Math.abs(lines), 20);
    if (this.term.modes.mouseTrackingMode !== 'none') {
      // 交给 xterm 自己的鼠标服务编码：真滚轮走的就是它，自动按程序协商的协议（X10 不报
      // 滚轮）和编码（默认 / SGR / SGR 像素）出字节，经 onData / onBinary 发出去。
      const mouse = this.core?.coreMouseService;
      if (typeof mouse?.triggerMouseEvent !== 'function') return;
      const screen = this.term.element?.querySelector('.xterm-screen')?.getBoundingClientRect();
      const x = screen ? Math.max(0, clientX - screen.left) : 0;
      const y = screen ? Math.max(0, clientY - screen.top) : 0;
      const col = screen ? Math.min(this.term.cols - 1, Math.floor(x / (screen.width / this.term.cols))) : 0;
      const row = screen ? Math.min(this.term.rows - 1, Math.floor(y / (screen.height / this.term.rows))) : 0;
      // CoreMouseButton.WHEEL = 4；CoreMouseAction.UP = 0（看更早的）/ DOWN = 1。
      for (let i = 0; i < n; i++) {
        mouse.triggerMouseEvent.call(mouse, { col, row, x, y, button: 4, action: older ? 0 : 1, ctrl: false, alt: false, shift: false });
      }
    } else if (this.term.buffer.active.type === 'alternate') {
      for (let i = 0; i < n; i++) this.sendKey(older ? 'up' : 'down');
    } else {
      this.term.scrollLines(older ? -n : n);
    }
  }

  private imeClaim = false;
  private imeComposing = false;
  private imeHooked = false;

  /** iOS 第三方输入法补丁的 textarea 监听（textarea 在 open 之后才存在）。 */
  private hookImeTextarea(): void {
    const ta = this.term.textarea;
    if (!IS_TOUCH || !ta || this.imeHooked) return;
    this.imeHooked = true;
    const opts = { capture: true, passive: true } as const;
    ta.addEventListener('compositionstart', () => { this.imeComposing = true; this.imeClaim = false; }, opts);
    ta.addEventListener('compositionend', () => { this.imeComposing = false; this.imeClaim = false; }, opts);
    ta.addEventListener('blur', () => { this.imeClaim = false; }, opts);
    ta.addEventListener('keyup', () => { this.imeClaim = false; }, opts);
    // 一个被接管的按键可能触发多次 input（连按空格变句号 = 删 + 插；语音纠错 = 多次删），
    // 所以不按 input 复位，整轮转发，keyup / compositionstart 才收口。
    ta.addEventListener('input', (e) => {
      if (!this.imeClaim || this.imeComposing) return;
      const ev = e as InputEvent;
      const type = ev.inputType || '';
      if (type.startsWith('delete')) { this.term.input('\x7f', true); return; }
      // 只认 composed 的 insertText：paste / replacement 由 xterm 自己处理，转发会重复。
      if (ev.data && ev.composed && type === 'insertText') this.term.input(ev.data, true);
    }, opts);
  }

  /** 返回 false = 这个按键由输入法补丁接管，xterm 跳过。 */
  private imeKeydown(ev: KeyboardEvent): boolean {
    // iOS 合成按键常常没有 keyup，每次 keydown 先复位，避免上一轮卡在接管状态重复发字。
    this.imeClaim = false;
    if (this.imeComposing) return true;
    if (ev.keyCode === 229) { this.imeClaim = true; return false; }
    // textarea 非空 = 输入法编辑中：一次退格的 N 个删除事件都要转给终端；空的就是普通退格。
    if (ev.keyCode === 8 && (this.term.textarea?.value.length ?? 0) > 0) { this.imeClaim = true; return false; }
    return true;
  }

  get label(): string {
    return this.info?.label ?? (this.target.kind === 'shell' ? 'shell' : this.target.session);
  }

  get id(): string | null { return this.info?.id ?? null; }

  attach(host: HTMLElement): void {
    if (this.element.parentElement !== host) host.appendChild(this.element);
    if (this.active) this.ensureOpened();
    if (this.active) this.scheduleFit();
  }

  detach(): void {
    this.element.remove();
  }

  setActive(active: boolean, focus = false): void {
    this.active = active;
    this.element.classList.toggle('is-active', active);
    if (!active) return;
    if (this.element.isConnected) this.ensureOpened();
    this.scheduleFit();
    if (focus) this.term.focus();
  }

  /**
   * 第一次显示时才 open xterm：open 要在可见节点上才量得出字宽，隐藏状态下 open 会拿到
   * 0 宽字格。没 open 的终端照样能 write（xterm 先解析进缓冲），不丢输出。
   */
  private ensureOpened(): void {
    if (this.opened) return;
    this.opened = true;
    this.term.open(this.element);
    // 跟随另一端时，原生网格溢出可能出现外层滚动条。只观察外框变化，避免滚动条触发抢回尺寸。
    this.resizeObserver.observe(this.element, { box: 'border-box' });
    this.hookImeTextarea();
  }

  /** 按真实字宽算出的尺寸（建 PTY 时直接用，免得起完再 resize 一次）。 */
  proposedSize(): { cols: number; rows: number } | null {
    if (!this.opened || !this.element.isConnected || this.element.clientWidth === 0) return null;
    const d = this.fit.proposeDimensions();
    return d ? clampTerminalSize(d.cols, d.rows) : null;
  }

  /** 绑定服务端终端并连上 WS。 */
  bind(info: HostTerminalInfo): void {
    this.info = info;
    this.connect();
  }

  fail(error: string): void {
    this.status = 'failed';
    this.error = error;
    this.onChange();
  }

  setRenderer(mode: RendererMode): void {
    if (mode === 'webgl' && !this.webgl && this.opened) {
      try {
        const addon = new WebglAddon();
        addon.onContextLoss(() => {
          // GPU 上下文被回收（驱动重置 / 上下文数超限）：退回 DOM，内容由 xterm 自己重画。
          addon.dispose();
          if (this.webgl === addon) this.webgl = null;
          this.renderer = 'dom';
          this.onChange();
        });
        this.term.loadAddon(addon);
        this.webgl = addon;
        this.renderer = 'webgl';
      } catch {
        this.webgl = null;
        this.renderer = 'dom';
      }
    } else if (mode === 'dom' && this.webgl) {
      this.webgl.dispose();
      this.webgl = null;
      this.renderer = 'dom';
    }
  }

  setFontSize(size: number): void {
    this.term.options.fontSize = size;
    this.scheduleFit();
  }

  setVisibility(hidden: boolean): void {
    this.sendControl({ t: 'visibility', hidden });
    if (!hidden && this.active) this.scheduleFit();
  }

  /** 别的端在用、本地跟随显示中。 */
  get isFollowing(): boolean { return this.following; }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.reconnectSeq += 1;
    this.clipboardRepair = null;
    this.clearReconnectTimer();
    if (this.ackTimer !== null) clearTimeout(this.ackTimer);
    if (this.resizeTimer !== null) clearTimeout(this.resizeTimer);
    if (this.gestureNavReset !== null) clearTimeout(this.gestureNavReset);
    if (this.fitFrame !== null) cancelAnimationFrame(this.fitFrame);
    this.resizeObserver.disconnect();
    const ws = this.ws;
    this.ws = null;
    if (ws) { ws.onclose = null; try { ws.close(); } catch { /* ignore */ } }
    this.webgl?.dispose();
    this.webgl = null;
    this.term.dispose();
    this.element.remove();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  // ── 连接 ────────────────────────────────────────────────────────────────
  private connect(): void {
    if (this.disposed || !this.info) return;
    this.status = this.status === 'open' || this.status === 'reconnecting' || this.status === 'disconnected'
      ? 'reconnecting'
      : 'connecting';
    this.onChange();
    const ws = new WebSocket(wsUrl(this.info.id));
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    this.serverSize = null;
    if (this.resizeTimer !== null) { clearTimeout(this.resizeTimer); this.resizeTimer = null; }
    this.jsonFrames = false;
    const thisGen = ++this.connGen;
    this.clipboardRepair = null;
    // 解析进度走到这条新连接的数据时才切代次；旧连接给的主控身份也到此作废，等新 role。
    this.term.write(EMPTY_BYTES, () => {
      this.parseGen = thisGen;
      this.owner = false;
    });
    this.processed = 0;
    if (this.ackTimer !== null) { clearTimeout(this.ackTimer); this.ackTimer = null; }
    this.replayNext = false;
    this.claimAfterReplay = false;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.reconnectDelay = INITIAL_RECONNECT_DELAY_MS;
      this.reconnectAttempt = 0;
      this.reconnectSeq += 1;
      this.clearReconnectTimer();
      this.status = 'open';
      this.onChange();
      // 尺寸等 hello 带来 PTY 的真实尺寸后再定（断线期间可能被别的端改过）。
      if (document.hidden) this.sendControl({ t: 'visibility', hidden: true });
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      if (typeof ev.data === 'string') {
        const msg = parseServerControl(ev.data);
        if (msg?.t === 'hello') {
          this.info = msg.terminal;
          this.element.classList.toggle('is-fixed-grid', msg.terminal.fixedSize === true);
          this.jsonFrames = msg.frameEncoding === 'json';
          // 重放内容是在 PTY 当前网格上产生的（含绝对光标定位），先按这个网格解析；前台
          // 标签等重放解析完再接管尺寸（tmux 新 attach 的客户端也是这样）。
          this.serverSize = { cols: msg.terminal.cols, rows: msg.terminal.rows };
          this.queueGrid(msg.terminal.cols, msg.terminal.rows);
          this.claimAfterReplay = true;
          this.onChange();
        } else if (msg?.t === 'data') {
          this.writeTerminalOutput(msg.d.length > 0 ? base64ToBytes(msg.d) : EMPTY_BYTES);
        } else if (msg?.t === 'size') {
          // PTY 尺寸变了（不论哪端发起的，含本端——服务端会回给发起者）：排在已收输出之后、
          // 按到达顺序逐个生效。之前的输出是在旧网格上产生的，xterm 的 write 又是异步解析，
          // 直接 resize 会让它们按新网格解析（折行错、光标被夹）。
          this.serverSize = { cols: msg.cols, rows: msg.rows };
          this.queueGrid(msg.cols, msg.rows);
        } else if (msg?.t === 'role') {
          // 主控交接同样按输出顺序生效：交接点之前的查询归旧主控答，之后的归新主控，
          // 各端解析进度不一也不会重复应答或没人应答。
          const owner = msg.owner;
          this.term.write(EMPTY_BYTES, () => { this.owner = owner; });
        } else if (msg?.t === 'replay') {
          this.replayNext = true;
        } else if (msg?.t === 'exit') {
          this.markExited(msg.code);
        }
        return;
      }
      this.writeTerminalOutput(new Uint8Array(ev.data as ArrayBuffer));
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.status === 'exited' || this.disposed) return;
      this.status = 'reconnecting';
      this.onChange();
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null || this.disposed) return;
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, MAX_RECONNECT_DELAY_MS);
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      void this.reconnect();
    }, delay);
  }

  /** 重连前确认服务端终端还在：被回收/关掉了就停在「已退出」，不无限重试。 */
  private async reconnect(): Promise<void> {
    if (this.disposed || !this.info) return;
    const seq = ++this.reconnectSeq;
    this.reconnectAttempt += 1;
    this.onChange();
    try {
      const { terminals } = await api<{ terminals: HostTerminalInfo[] }>(HOST_TERMINAL_API);
      if (this.disposed || !this.info || seq !== this.reconnectSeq || this.status === 'exited' || this.status === 'open') {
        return;
      }
      if (!terminals.some(t => t.id === this.info!.id)) {
        this.markExited(null);
        return;
      }
    } catch {
      if (this.disposed || seq !== this.reconnectSeq || this.status === 'exited' || this.status === 'open') {
        return;
      }
      // dashboard 正在重启之类：继续退避重试。
      this.scheduleReconnect();
      return;
    }
    this.connect();
  }

  private markExited(code: number | null): void {
    if (this.status === 'exited') return;
    this.reconnectSeq += 1;
    this.clearReconnectTimer();
    this.reconnectAttempt = 0;
    this.status = 'exited';
    this.exitCode = code;
    const ws = this.ws;
    this.ws = null;
    if (ws) { ws.onclose = null; try { ws.close(); } catch { /* ignore */ } }
    this.onChange();
  }

  private writeTerminalOutput(bytes: Uint8Array): void {
    const n = bytes.length;
    const gen = this.connGen;
    const replay = this.replayNext;
    this.replayNext = false;
    const claimAfter = replay && this.claimAfterReplay;
    if (replay) this.claimAfterReplay = false;
    // 只在解析重放帧本身时屏蔽应答：前面可能还排着正常输出（服务端重同步前会先冲掉
    // 待发帧），它们里的实时查询照常要应答。空写的回调在之前的数据都解析完后才触发，
    // 正好卡在重放帧开始解析之前。
    if (replay) this.term.write(EMPTY_BYTES, () => { this.replaying++; });
    this.term.write(bytes, () => {
      if (replay) this.replaying--;
      if (gen === this.connGen) this.followFixedGridBottom();
      if (gen === this.connGen) this.onProcessed(n);
      if (claimAfter && gen === this.connGen) {
        if (this.info?.fixedSize) this.scheduleFit();
        else this.claimSize(true);
      }
    });
  }

  private sendBytes(bytes: Uint8Array<ArrayBuffer>): void {
    if (this.ws?.readyState !== WebSocket.OPEN || !bytes.length) return;
    if (this.jsonFrames) {
      this.sendControl({ t: 'in', d: bytesToBase64(bytes) });
      return;
    }
    this.ws.send(bytes);
  }

  private sendControl(msg: HostTerminalClientControl): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  // ── 流控 ────────────────────────────────────────────────────────────────
  private onProcessed(n: number): void {
    this.processed += n;
    if (this.processed >= HOST_TERMINAL_ACK_BYTES) {
      this.flushAck();
    } else if (this.ackTimer === null) {
      this.ackTimer = window.setTimeout(() => this.flushAck(), ACK_IDLE_MS);
    }
  }

  private flushAck(): void {
    if (this.ackTimer !== null) { clearTimeout(this.ackTimer); this.ackTimer = null; }
    if (this.processed <= 0) return;
    this.sendControl({ t: 'ack', bytes: this.processed });
    this.processed = 0;
  }

  // ── 尺寸 ────────────────────────────────────────────────────────────────
  // 「谁在用听谁的」：本端有交互（输入 / 点按 / 容器变化 / 切到前台）就请求把终端改成自己
  // 容器的尺寸。本地网格不自己改，只跟服务端的 `size` 事件走（本端发起的也会回过来），
  // 按输出流顺序生效——网格因此始终等于「这段输出产生时的 PTY 尺寸」。
  private scheduleFit(): void {
    if (!this.opened || !this.active || this.fitFrame !== null) return;
    this.fitFrame = requestAnimationFrame(() => {
      this.fitFrame = null;
      if (this.info?.fixedSize) {
        // DOM and WebGL can settle font measurements in different animation frames.
        this.fitFrame = requestAnimationFrame(() => {
          this.fitFrame = requestAnimationFrame(() => {
            this.fitFrame = null;
            this.updateFollowing();
            this.followFixedGridBottom();
            this.claimSize();
          });
        });
        return;
      }
      this.claimSize();
    });
  }

  /**
   * 请求 PTY 改成本地容器的尺寸。后台标签页、隐藏标签不接管。
   * immediate：由输入触发时先发 resize，跳过拖拽窗口时用的节流。
   */
  private claimSize(immediate = false): void {
    if (!this.active || document.hidden || !this.serverSize) return;
    const want = this.proposedSize();
    if (!want) return;
    if (this.serverSize && this.serverSize.cols === want.cols && this.serverSize.rows === want.rows) return;
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    const send = () => {
      if (this.resizeTimer !== null) { clearTimeout(this.resizeTimer); this.resizeTimer = null; }
      if (!this.active || document.hidden || this.ws?.readyState !== WebSocket.OPEN) return;
      const size = this.proposedSize();
      if (!size) return;
      if (this.serverSize && this.serverSize.cols === size.cols && this.serverSize.rows === size.rows) return;
      // 乐观记下：同一尺寸不重复请求；真正改网格等服务端回 `size`。
      this.serverSize = size;
      this.sendControl({ t: 'resize', ...size });
    };
    if (immediate) { send(); return; }
    // 拖拽窗口时尾随节流——每次 resize 都会让 TUI 整屏重画。
    if (this.resizeTimer === null) this.resizeTimer = window.setTimeout(send, RESIZE_SEND_MS);
  }

  /** 在当前输出流位置排一个网格变更：之前收到的输出都按旧网格解析完再改。 */
  private queueGrid(cols: number, rows: number): void {
    this.term.write(EMPTY_BYTES, () => {
      if (this.term.cols !== cols || this.term.rows !== rows) this.term.resize(cols, rows);
      this.updateFollowing();
      this.followFixedGridBottom();
    });
  }

  /** 固定网格的单行像素高（用于 deltaMode=1 的滚轮换算）；量不到时退回字号估算。 */
  private fixedLineHeight(): number {
    const screen = this.term.element?.querySelector('.xterm-screen') as HTMLElement | null;
    const h = screen?.getBoundingClientRect().height ?? 0;
    if (h > 0 && this.term.rows > 0) return h / this.term.rows;
    return Math.max(8, (this.term.options.fontSize ?? DEFAULT_FONT_SIZE) * 1.2);
  }

  /** Keep bottom-anchored TUI menus visible in an oversized native grid, like the session terminal. */
  private followFixedGridBottom(): void {
    if (!this.info?.fixedSize || !this.fixedGridFollow || !this.active || !this.element.isConnected) return;
    this.element.scrollTop = this.element.scrollHeight;
  }

  /** 网格和本地容器对不上 = 正按别的端的尺寸显示（UI 上提示「跟随其它端」）。 */
  private updateFollowing(): void {
    const want = this.active ? this.proposedSize() : null;
    const following = !!want && (want.cols !== this.term.cols || want.rows !== this.term.rows);
    if (following !== this.following) {
      this.following = following;
      this.onChange();
    }
  }

  // ── 键位 ────────────────────────────────────────────────────────────────
  private handleKey(ev: KeyboardEvent): boolean {
    if (ev.type !== 'keydown') return true;
    if (IS_TOUCH && !this.imeKeydown(ev)) return false;
    const mod = IS_MAC ? ev.metaKey : ev.ctrlKey;
    // Ctrl+Shift+C / Ctrl+Shift+V（Linux/Windows 终端惯例）；macOS 的 Cmd+C/V 走浏览器原生。
    if (!IS_MAC && ev.ctrlKey && ev.shiftKey && !ev.altKey) {
      const k = ev.key.toLowerCase();
      if (k === 'c') {
        const selection = this.term.getSelection();
        if (selection) {
          ev.preventDefault();
          void copyText(selection).then(() => this.term.focus());
        }
        return false;
      }
      // 不 preventDefault：交给浏览器原生粘贴，xterm 的 paste 监听会按括号粘贴发出去。
      if (k === 'v') return false;
    }
    // Ctrl/Cmd + = / - / 0：字号（Ghostty 同款），不让浏览器整页缩放。
    if (mod && !ev.altKey && (ev.key === '=' || ev.key === '+' || ev.key === '-' || ev.key === '0')) {
      ev.preventDefault();
      this.onFocusRequest(this);
      workspace.adjustFontSize(ev.key === '0' ? 0 : ev.key === '-' ? -1 : 1);
      return false;
    }
    return true;
  }
}

type Listener = () => void;

/** 一个在途关闭：promise 在标签移除或确认失败后 settle；reportExit 由视图 WS exit 通知触发。 */
interface ClosingEntry {
  promise: Promise<void>;
  reportExit: () => void;
}

export class HostTerminalWorkspace {
  inventoryState: 'loading' | 'ready' | 'failed' = 'loading';
  private inventoryRead = 0;
  views: HostTerminalView[] = [];
  activeUid: string | null = null;
  fontSize = DEFAULT_FONT_SIZE;
  private host: HTMLElement | null = null;
  private listeners = new Set<Listener>();
  private webglOrder: HostTerminalView[] = [];
  private closing = new Map<HostTerminalView, ClosingEntry>();
  private synced = false;
  private pendingInventories = new Set<Set<string>>();
  private visibilityBound = false;
  private onlineBound = false;
  private readonly handleWindowOnline = (): void => {
    this.reconnectOnOnline();
  };

  /** 关闭确认超时；默认 10s，测试可注入短超时用真实定时器快速验证。 */
  constructor(private readonly closeConfirmTimeoutMs: number = CLOSE_CONFIRM_TIMEOUT_MS) {}

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  private emit = (): void => { for (const fn of this.listeners) fn(); };

  get activeView(): HostTerminalView | null {
    return this.views.find(v => v.uid === this.activeUid) ?? null;
  }

  mount(host: HTMLElement): void {
    this.host = host;
    this.fontSize = readFontSize();
    this.bindVisibility();
    this.bindOnline();
    for (const view of this.views) view.attach(host);
    this.applyActive(true);
    if (!this.synced) void this.syncFromServer();
  }

  unmount(): void {
    this.unbindOnline();
    for (const view of this.views) view.detach();
    this.host = null;
  }

  /** 浏览器网络恢复（online）时，立刻唤醒所有断线重连中的终端视图。 */
  reconnectOnOnline(): number {
    let triggered = 0;
    for (const view of this.views) {
      if (view.status === 'reconnecting' || view.status === 'disconnected') {
        if (view.reconnectNow()) triggered += 1;
      }
    }
    return triggered;
  }

  /** 页面首次挂载：把服务端已有的终端（别的标签页/刷新前开的）都接回来。 */
  async syncFromServer(): Promise<void> {
    const read = ++this.inventoryRead;
    this.inventoryState = 'loading';
    this.emit();
    this.synced = true;
    // A list taken before a local tab was removed can still contain its old terminal.
    const retired = new Set<string>();
    this.pendingInventories.add(retired);
    let terminals: HostTerminalInfo[] = [];
    try {
      terminals = await readHostTerminalInventory();
    } catch {
      if (read === this.inventoryRead) {
        this.inventoryState = 'failed';
        this.synced = false;
        this.emit();
      }
      return;
    } finally {
      this.pendingInventories.delete(retired);
    }
    // 代次只决定 UI 状态归属：只有最新一次读取能写 inventoryState。请求发起
    // 顺序不保证服务端清单的生成顺序——延迟到达的旧请求可能带着更新的清单，
    // 所以过期成功响应仍走下面的幂等合并，不能直接丢弃；仅当最新一代已失败、
    // 且响应到达时页面仍是零标签的可见冷启动失败态时，才丢弃过期响应（对应
    // e2e 中「较新读取被拒绝后忽略旧成功」与「温读转冷」两个时序）。已有
    // 标签时失败块不渲染，温态并发的旧清单必须继续合并其中的新终端。
    const isLatestRead = read === this.inventoryRead;
    // 该字段可能已被更新一代请求的 catch 写成 'failed'（跨异步续体交错）；
    // 本方法开头的赋值会让 TS 把属性流类型收窄成 'loading'，这里显式按联合类型读取。
    const latestState = this.inventoryState as 'loading' | 'ready' | 'failed';
    if (!isLatestRead && latestState === 'failed' && this.views.length === 0) return;
    if (isLatestRead) this.inventoryState = 'ready';
    const known = new Set(this.views.map(v => v.id).filter(Boolean));
    for (const info of terminals.sort((a, b) => a.createdAt - b.createdAt)) {
      if (known.has(info.id) || retired.has(info.id)) continue;
      const view = this.createView(info.target);
      view.bind(info);
      if (!this.activeUid) this.activeUid = view.uid;
    }
    this.applyActive();
    this.emit();
  }

  async listTargets(): Promise<HostTerminalTargets> {
    return (await api<{ targets: HostTerminalTargets }>(`${HOST_TERMINAL_API}/targets`)).targets;
  }

  /** 打开目标：tmux/herdr 已有标签就切过去，否则新建。 */
  async open(target: HostTerminalTarget, reopenIndex?: number): Promise<void> {
    if (target.kind !== 'shell') {
      // 正在关闭的旧标签不能当作可复用目标：它的移除还在等关闭确认，复用会吞掉这次
      // 打开——旧标签随后被移除、新终端却没创建（关闭在途时重选同一 tmux/herdr 目标）。
      const existing = this.views.find(v => v.key === hostTerminalTargetKey(target)
        && v.status !== 'exited' && v.status !== 'failed' && !this.closing.has(v));
      if (existing) { this.activate(existing.uid); return; }
    }
    const view = this.createView(target, reopenIndex);
    this.activeUid = view.uid;
    this.applyActive(true);
    this.emit();
    const size = view.proposedSize();
    try {
      const { terminal } = await api<{ terminal: HostTerminalInfo }>(HOST_TERMINAL_API, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...controlCsrfHeaders() },
        body: JSON.stringify({ target, ...(size ?? {}) }),
      });
      // 创建请求在途时标签已被关掉：服务端刚起的终端也一并关掉，别留到空闲回收。
      if (!this.views.includes(view)) {
        void this.closeRemote(terminal.id).catch(() => { /* Closed before the server assigned an ID. */ });
        return;
      }
      // 创建请求在途时选择器触发的同步可能已经把这个终端接回来了：留那一个，丢掉占位。
      const twin = this.views.find(v => v !== view && v.id === terminal.id);
      if (twin) {
        const selected = this.activeUid === view.uid;
        if (reopenIndex !== undefined) {
          // 保留占位标签的实际位置，用户可能在等 POST 时又开关了别的标签。
          this.views.splice(this.views.indexOf(twin), 1);
          this.views.splice(this.views.indexOf(view), 0, twin);
        }
        this.removeView(view);
        if (selected) this.activate(twin.uid);
        return;
      }
      view.bind(terminal);
    } catch (err) {
      view.fail(err instanceof Error ? err.message : String(err));
    }
    this.emit();
  }

  /** 已退出的标签原地重开同一目标。 */
  async reopen(view: HostTerminalView): Promise<void> {
    const index = this.views.indexOf(view);
    if (index < 0) return;
    this.removeView(view);
    await this.open(view.target, index);
  }

  isClosing(view: HostTerminalView): boolean {
    return this.closing.has(view);
  }

  async close(view: HostTerminalView): Promise<void> {
    const pending = this.closing.get(view);
    if (pending) return pending.promise;
    if (!this.views.includes(view)) return;
    const id = view.id;
    if (!id || view.status === 'exited') {
      this.removeView(view);
      return;
    }

    // 三个关闭确认信号竞速：HTTP 明确 ok:true；WS exit 帧（进程已结束，独立于 HTTP）；
    // 有限超时。任一确认到达就移除标签；HTTP 失败且视图仍活着、或超时，则抛错交给 UI
    // 提示并保留标签，closing 锁在 finally 释放，用户可以重试。
    let reportExit = (): void => {};
    const exitConfirmed = new Promise<void>(resolve => { reportExit = resolve; });
    const abort = new AbortController();
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    const closeTimeout = new Promise<never>((_resolve, reject) => {
      timeoutTimer = setTimeout(() => {
        abort.abort();
        reject(new Error('terminal_close_confirmation_timeout'));
      }, this.closeConfirmTimeoutMs);
    });

    const request = Promise.race([
      this.closeRemote(id, abort.signal).then(() => undefined),
      exitConfirmed,
      closeTimeout,
    ])
      .then(() => this.removeView(view))
      .catch((error: unknown) => {
        // 兜底：HTTP 拒绝与 exit 通知同批到达、竞速先后不确定时，以视图当前状态为准。
        if (view.status === 'exited') {
          this.removeView(view);
          return;
        }
        throw error;
      })
      .finally(() => {
        if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
        this.closing.delete(view);
        this.emit();
      });

    this.closing.set(view, { promise: request, reportExit });
    this.emit();
    return request;
  }

  private async closeRemote(id: string, signal?: AbortSignal): Promise<void> {
    const result = await api<{ ok?: boolean }>(`${HOST_TERMINAL_API}/${encodeURIComponent(id)}/close`, {
      method: 'POST',
      headers: controlCsrfHeaders(),
      signal,
    });
    if (result.ok !== true) throw new Error('unconfirmed_terminal_close');
  }

  activate(uid: string): void {
    this.activeUid = uid;
    this.applyActive(true);
    this.emit();
  }

  adjustFontSize(delta: number): void {
    const next = delta === 0 ? DEFAULT_FONT_SIZE : Math.max(8, Math.min(32, this.fontSize + delta));
    this.fontSize = next;
    try { localStorage.setItem(FONT_SIZE_KEY, String(next)); } catch { /* private mode */ }
    for (const view of this.views) view.setFontSize(next);
    this.emit();
  }

  private createView(target: HostTerminalTarget, index = this.views.length): HostTerminalView {
    // #4191：视图状态回调经 notifyViewChange 接线，WS exit 可独立确认在途关闭；
    // #4210：index 支持重开时把新标签插回原位置（缺省追加到末尾，等价旧 push）。
    const view = new HostTerminalView(target, () => this.notifyViewChange(view), v => this.activate(v.uid));
    this.views.splice(index, 0, view);
    if (this.host) view.attach(this.host);
    view.setFontSize(this.fontSize);
    return view;
  }

  /**
   * HostTerminalView 的状态变化回调（连接状态、hello、exit 帧等）。先照旧通知 React
   * 重绘；若视图在关闭在途期间进入 exited，WS exit 本身就是独立的关闭确认，立即放行
   * 关闭竞速，不必等待可能悬挂的 HTTP 回执。
   */
  notifyViewChange(view: HostTerminalView): void {
    this.emit();
    if (view.status === 'exited') this.closing.get(view)?.reportExit();
  }

  private removeView(view: HostTerminalView): void {
    const index = this.views.indexOf(view);
    if (index < 0) return;
    if (view.id) for (const retired of this.pendingInventories) retired.add(view.id);
    const wasActive = view.uid === this.activeUid;
    this.views.splice(index, 1);
    this.webglOrder = this.webglOrder.filter(v => v !== view);
    view.dispose();
    if (wasActive) {
      const next = this.views[Math.min(index, this.views.length - 1)];
      this.activeUid = next ? next.uid : null;
    }
    this.applyActive(wasActive);
    this.emit();
  }

  private applyActive(focus = false): void {
    const active = this.activeView;
    for (const view of this.views) view.setActive(view === active, focus && view === active);
    if (active && this.host) this.promoteRenderer(active);
  }

  /** GPU 渲染器只给最近用过的 MAX_WEBGL_VIEWS 个标签，其余退回 DOM（隐藏时本来也不画）。 */
  private promoteRenderer(view: HostTerminalView): void {
    const mode = preferredRenderer();
    if (mode === 'dom') { view.setRenderer('dom'); return; }
    this.webglOrder = [view, ...this.webglOrder.filter(v => v !== view)];
    for (const [i, v] of this.webglOrder.entries()) v.setRenderer(i < MAX_WEBGL_VIEWS ? 'webgl' : 'dom');
    this.webglOrder = this.webglOrder.slice(0, MAX_WEBGL_VIEWS);
  }

  private bindVisibility(): void {
    if (this.visibilityBound || typeof document === 'undefined') return;
    this.visibilityBound = true;
    document.addEventListener('visibilitychange', () => {
      for (const view of this.views) view.setVisibility(document.hidden);
    });
  }

  private bindOnline(): void {
    if (this.onlineBound || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    this.onlineBound = true;
    window.addEventListener('online', this.handleWindowOnline);
  }

  private unbindOnline(): void {
    if (!this.onlineBound) return;
    this.onlineBound = false;
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('online', this.handleWindowOnline);
    }
  }
}

export const workspace = new HostTerminalWorkspace();
