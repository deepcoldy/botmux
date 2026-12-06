import type React from 'react';
import { useEffect, useState } from 'react';
import { t } from '../ui.js';
import { formatDuration, formatFileSize, mediaProxyUrl } from './types.js';

export interface LightboxImage {
  src: string;
  alt?: string;
  downloadUrl?: string;
}

function fileCategory(fileName?: string): 'pdf' | 'code' | 'sheet' | 'archive' | 'doc' | 'generic' {
  const lower = (fileName ?? '').toLowerCase();
  if (lower.endsWith('.pdf')) return 'pdf';
  if (/\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|c|cpp|h|sh|json|yaml|yml|toml|xml|html|css|sql|log)$/.test(lower)) return 'code';
  if (/\.(csv|xls|xlsx|ods)$/.test(lower)) return 'sheet';
  if (/\.(zip|tar|gz|tgz|rar|7z)$/.test(lower)) return 'archive';
  if (/\.(md|txt|doc|docx|rtf)$/.test(lower)) return 'doc';
  return 'generic';
}

function FileGlyph(props: { kind: ReturnType<typeof fileCategory> }): React.JSX.Element {
  const badge: Record<ReturnType<typeof fileCategory>, string> = {
    pdf: 'PDF',
    code: '</>',
    sheet: 'XLS',
    archive: 'ZIP',
    doc: 'DOC',
    generic: 'FILE',
  };
  return (
    <span className={`fh-file-icon fh-file-icon-${props.kind}`} aria-hidden="true">
      <svg viewBox="0 0 28 32" width="28" height="32" fill="none">
        <path
          d="M4 3.5A2.5 2.5 0 0 1 6.5 1h10.8L24 7.7V28.5a2.5 2.5 0 0 1-2.5 2.5h-15A2.5 2.5 0 0 1 4 28.5v-25Z"
          fill="currentColor"
          fillOpacity="0.14"
          stroke="currentColor"
          strokeWidth="1.5"
        />
        <path d="M17 1v7h7" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
      </svg>
      <span className="fh-file-icon-badge">{badge[props.kind]}</span>
    </span>
  );
}

interface ImageThumbProps {
  sessionId: string;
  messageId: string;
  imageKey: string;
  alt?: string;
  width?: number;
  height?: number;
  compact?: boolean;
  onOpenLightbox?: (img: LightboxImage) => void;
}

export function FeishuImageThumb(props: ImageThumbProps): React.JSX.Element {
  const src = mediaProxyUrl(props.sessionId, props.messageId, props.imageKey, 'image');
  return <ImageThumb key={src} {...props} src={src} />;
}

function ImageThumb(props: ImageThumbProps & { src: string }): React.JSX.Element {
  const { src } = props;
  const [failed, setFailed] = useState(false);
  // No forged extension: the proxy sniffs the real MIME, and the Feishu image
  // key carries no type information (a .png name would lie for JPEG/GIF/WebP).
  const downloadUrl = mediaProxyUrl(props.sessionId, props.messageId, props.imageKey, 'image', {
    download: true,
    name: props.imageKey,
  });

  if (failed) {
    return (
      <button type="button" className="fh-media-error" onClick={() => setFailed(false)}>
        <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <rect x="2.5" y="3.5" width="15" height="13" rx="2" />
          <path d="M5.5 13.5 8.5 10l2.5 2.5 2-2 2.5 3" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <span>{t('sessions.history.imageLoadFail')}{props.alt ? ` · ${props.alt}` : ''}</span>
      </button>
    );
  }

  return (
    <button
      type="button"
      className={`fh-image-thumb${props.compact ? ' is-compact' : ''}`}
      onClick={() => props.onOpenLightbox?.({ src, alt: props.alt, downloadUrl })}
      aria-label={props.alt || 'Preview image'}
    >
      <img
        src={src}
        alt={props.alt ?? ''}
        loading="lazy"
        decoding="async"
        onError={() => setFailed(true)}
      />
    </button>
  );
}

export function FeishuFileCard(props: {
  sessionId: string;
  messageId: string;
  fileKey: string;
  fileName?: string;
  fileSize?: number;
}): React.JSX.Element {
  const displayName = props.fileName?.trim() || props.fileKey;
  const kind = fileCategory(displayName);
  const sizeLabel = formatFileSize(props.fileSize);
  const href = mediaProxyUrl(props.sessionId, props.messageId, props.fileKey, 'file', {
    name: displayName,
    download: true,
  });

  return (
    <div className="fh-file-card">
      <FileGlyph kind={kind} />
      <div className="fh-file-meta">
        <div className="fh-file-name" title={displayName}>{displayName}</div>
        {sizeLabel ? <div className="fh-file-size">{sizeLabel}</div> : null}
      </div>
      <a
        className="fh-file-download"
        href={href}
        download={displayName}
        rel="noopener noreferrer"
        title={t('sessions.history.download')}
        aria-label={`${t('sessions.history.download')} ${displayName}`}
      >
        <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
          <path d="M8 2.5v7.5m0 0-2.8-2.8M8 10l2.8-2.8M3 13h10" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </a>
    </div>
  );
}

export function FeishuAudioPlayer(props: {
  sessionId: string;
  messageId: string;
  fileKey: string;
  durationMs?: number;
}): React.JSX.Element {
  const src = mediaProxyUrl(props.sessionId, props.messageId, props.fileKey, 'file', {
    name: `${props.fileKey}.opus`,
  });
  const durationLabel = formatDuration(props.durationMs);

  return (
    <div className="fh-audio-card">
      <audio className="fh-audio-el" controls preload="none" src={src} />
      {durationLabel ? <span className="fh-media-duration">{durationLabel}</span> : null}
    </div>
  );
}

export function FeishuVideoPlayer(props: {
  sessionId: string;
  messageId: string;
  fileKey: string;
  imageKey?: string;
  fileName?: string;
  durationMs?: number;
}): React.JSX.Element {
  const src = mediaProxyUrl(props.sessionId, props.messageId, props.fileKey, 'file', {
    name: props.fileName || `${props.fileKey}.mp4`,
  });
  const poster = props.imageKey
    ? mediaProxyUrl(props.sessionId, props.messageId, props.imageKey, 'image')
    : undefined;
  const durationLabel = formatDuration(props.durationMs);

  return (
    <div className="fh-video-card">
      <video className="fh-video-el" controls preload="none" poster={poster} src={src} />
      {props.fileName || durationLabel ? (
        <div className="fh-video-meta">
          {props.fileName ? <span className="fh-video-name" title={props.fileName}>{props.fileName}</span> : null}
          {durationLabel ? <span className="fh-media-duration">{durationLabel}</span> : null}
        </div>
      ) : null}
    </div>
  );
}

export function FeishuSticker(props: {
  sessionId: string;
  messageId: string;
  fileKey: string;
}): React.JSX.Element {
  const [failed, setFailed] = useState(false);
  const src = mediaProxyUrl(props.sessionId, props.messageId, props.fileKey, 'image');
  if (failed) {
    return <span className="fh-sticker-fallback">[表情]</span>;
  }
  return (
    <img
      className="fh-sticker-img"
      src={src}
      alt="Sticker"
      loading="lazy"
      decoding="async"
      onError={() => setFailed(true)}
    />
  );
}

export function FeishuImageLightbox(props: {
  image: LightboxImage | null;
  onClose: () => void;
}): React.JSX.Element | null {
  useEffect(() => {
    if (!props.image) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        props.onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [props.image, props.onClose]);

  if (!props.image) return null;

  return (
    <div
      className="fh-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={props.image.alt || t('sessions.history.closeOverlay')}
      onClick={e => { if (e.target === e.currentTarget) props.onClose(); }}
    >
      <div className="fh-lightbox-toolbar">
        {props.image.downloadUrl ? (
          <a
            className="fh-lightbox-btn"
            href={props.image.downloadUrl}
            download
            rel="noopener noreferrer"
          >
            {t('sessions.history.download')}
          </a>
        ) : null}
        <button
          type="button"
          className="fh-lightbox-btn"
          onClick={props.onClose}
          aria-label={t('sessions.history.closeOverlay')}
        >
          ×
        </button>
      </div>
      <img className="fh-lightbox-img" src={props.image.src} alt={props.image.alt ?? ''} />
    </div>
  );
}
