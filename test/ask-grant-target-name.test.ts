import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultResolveTargetName } from '../src/im/lark/ask-grant-request.js';

const getUserProfileMock = vi.fn(async (): Promise<{ name: string } | null> => null);
const findChatUserMemberMock = vi.fn(async (): Promise<{ openId: string; name?: string } | null> => null);
const listObservedMock = vi.fn((): any[] => []);
const deps = () => ({
  getUserProfile: getUserProfileMock,
  findChatUserMember: findChatUserMemberMock,
  listObservedBots: listObservedMock,
});

beforeEach(() => {
  getUserProfileMock.mockReset().mockResolvedValue(null);
  findChatUserMemberMock.mockReset().mockResolvedValue(null);
  listObservedMock.mockReset().mockReturnValue([]);
});

describe('ask grant target name resolution', () => {
  it('contact 41050 后用群成员真实姓名，命中即不再返回 masked open_id', async () => {
    findChatUserMemberMock.mockResolvedValue({ openId: 'ou_clicker', name: '点击者甲' });
    await expect(defaultResolveTargetName('app', 'oc_chat', 'ou_clicker', deps())).resolves.toBe('点击者甲');
    expect(getUserProfileMock).toHaveBeenCalledWith('app', 'ou_clicker');
    expect(findChatUserMemberMock).toHaveBeenCalledWith('app', 'oc_chat', 'ou_clicker');
  });

  it('通讯录有名字时不额外翻群成员；observed 名字仍保持既有优先级', async () => {
    getUserProfileMock.mockResolvedValue({ name: '通讯录名字' });
    await expect(defaultResolveTargetName('app', 'oc_chat', 'ou_clicker', deps())).resolves.toBe('通讯录名字');
    expect(findChatUserMemberMock).not.toHaveBeenCalled();

    listObservedMock.mockReturnValue([{ openId: 'ou_clicker', name: '已观察名字' }]);
    await expect(defaultResolveTargetName('app', 'oc_chat', 'ou_clicker', deps())).resolves.toBe('已观察名字');
  });

  it('群成员也不可用时返回 undefined，让真人申请卡走原生 <at> 降级', async () => {
    getUserProfileMock.mockRejectedValue(new Error('41050'));
    findChatUserMemberMock.mockRejectedValue(new Error('no im:chat'));
    await expect(defaultResolveTargetName('app', 'oc_chat', 'ou_clicker', deps())).resolves.toBeUndefined();
  });
});
