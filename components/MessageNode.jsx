'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Card, Button, ButtonGroup } from 'react-bootstrap';
import { renderMessageMarkdown } from '../lib/messageMarkdown';
import { formatDiagnosticReport } from '../lib/diagnostics';
import MessageMenu from './MessageMenu';
import useActiveTheme from '../lib/useActiveTheme';
import { isComputerDevice } from '../lib/desktopGate';

// Icons for the Telegram-style context menu (Feather set, stroked by CSS).
const MENU_ICONS = {
  copy: (
    <>
      <rect x="9" y="9" width="12" height="12" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </>
  ),
  edit: <path d="M17 3a2.83 2.83 0 0 1 4 4L7.5 20.5 2 22l1.5-5.5z" />,
  branch: (
    <>
      <line x1="6" y1="3" x2="6" y2="15" />
      <circle cx="18" cy="6" r="3" />
      <circle cx="6" cy="18" r="3" />
      <path d="M18 9a9 9 0 0 1-9 9" />
    </>
  ),
  delete: (
    <>
      <polyline points="3 6 5 6 21 6" />
      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
      <line x1="10" y1="11" x2="10" y2="17" />
      <line x1="14" y1="11" x2="14" y2="17" />
    </>
  ),
};

function MenuIcon({ name }) {
  return (
    <svg className="tg-menu-icon" viewBox="0 0 24 24" focusable="false" aria-hidden="true">
      {MENU_ICONS[name]}
    </svg>
  );
}

// Targets that keep their own behaviour: following a link, copying a code
// block. Tapping those must not pop the message menu.
const INTERACTIVE_SELECTOR = 'a, button, input, textarea, select, label, option, summary';

export default function MessageNode({
  msg, siblings, index, switchBranch, handleCopy,
  handleBranch, deleteMessage, modelName,
  // Read-only turns (random mode opened on a phone/tablet): the message is
  // still shown in full, but the actions that change the conversation — Edit,
  // Branch and Delete — are hidden. Copy still works.
  readOnly = false,
  // Telegram-style edit: the message text moves down into the composer
  // instead of an inline form. The parent owns that edit state, so this
  // message only reports the request (onEdit) and whether it is the one
  // currently being edited (isEditing → the bubble stays outlined while
  // the text sits in the box at the bottom).
  isEditing = false,
  onEdit,
  // Stop the automatic retries on this reply (lib/resilience.js recovery loop).
  // Only rendered while a retry is actually running.
  onStopRecovery,
}) {

  // The Telegram themes (light and dark) drop the action row from the top of
  // every message and open those actions from a context menu instead —
  // right-click on a computer, a single tap on a phone or tablet. Every other
  // appearance keeps the original visible buttons, untouched. The menu
  // deliberately has no Retry and no in-conversation sibling switcher: a reply
  // is regenerated in a separate branch (a new conversation that copies the
  // history) rather than stacking competing replies inside one conversation.
  const theme = useActiveTheme();
  const isTelegram = theme === 'telegram' || theme === 'telegram-dark';
  // A computer right-clicks; a phone or tablet has no right button, so a
  // single tap on the message opens the same menu. Hybrid devices that report
  // a mouse are still handled per gesture through the pointer type.
  const [isComputer, setIsComputer] = useState(true);
  const lastPointerType = useRef('mouse');
  const [menu, setMenu] = useState(null); // { x, y } of the pointer
  const [toast, setToast] = useState('');
  const [diagnosticCopied, setDiagnosticCopied] = useState(false);
  const diagnosticTimer = useRef(null);
  const toastTimer = useRef(null);
  // The tap that closes the menu must not immediately open it again on the
  // message underneath.
  const ignoreTapsUntil = useRef(0);

  useEffect(() => {
    setIsComputer(isComputerDevice());
  }, []);

  useEffect(() => () => {
    clearTimeout(toastTimer.current);
    clearTimeout(diagnosticTimer.current);
  }, []);

  const hasTextSelection = () => {
    const selection = typeof window !== 'undefined' ? window.getSelection() : null;
    return !!selection && !selection.isCollapsed;
  };

  const showToast = (text) => {
    setToast(text);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(''), 1500);
  };

  const closeMenu = useCallback(() => {
    setMenu(null);
    ignoreTapsUntil.current = Date.now() + 350;
  }, []);

  // Right-click on a message: the Telegram menu replaces the browser's own.
  // Selection keeps its native menu, and while this message is being edited
  // (its text lives in the composer) the menu stays out of the way.
  const openContextMenu = (e) => {
    if (!isTelegram || isEditing) return;
    if (e.target instanceof Element && e.target.closest(INTERACTIVE_SELECTOR)) return;
    if (hasTextSelection()) return;
    e.preventDefault();
    setMenu({ x: e.clientX, y: e.clientY });
  };

  // Single tap on a phone or tablet. Links, the code-block Copy button and
  // the composer keep their own click behaviour; a message whose text is in
  // the composer for editing does not reopen the menu.
  const handleMessageClick = (e) => {
    if (!isTelegram || isEditing) return;
    const isTap = !isComputer || lastPointerType.current === 'touch' || lastPointerType.current === 'pen';
    if (!isTap) return;
    if (e.target instanceof Element && e.target.closest(INTERACTIVE_SELECTOR)) return;
    if (Date.now() < ignoreTapsUntil.current) return;
    if (hasTextSelection()) return;
    setMenu({ x: e.clientX, y: e.clientY });
  };

  const copyMessage = () => {
    handleCopy(msg.content);
    showToast('Copied');
  };

  // Structured failure report (stage, status, server detail, requestId…).
  // Present only on messages whose send/generation failed; the server also
  // stores it on LLM-failed replies, so the panel survives a reload.
  const diagnostic = msg.role !== 'user' && msg.diagnostic && typeof msg.diagnostic === 'object'
    ? msg.diagnostic
    : null;
  const diagnosticReport = diagnostic
    ? (diagnostic.report || formatDiagnosticReport(diagnostic))
    : '';

  // Self-healing retry in progress (see lib/resilience.js). While this is set
  // the bubble is *not* failed: the send dropped (offline, killed HTTP stream,
  // 502) and lib/chatSend.js is reconnecting on its own, keeping whatever text
  // already arrived. The note is replaced by the reply when a retry succeeds and
  // by the diagnostic panel only when recovery gives up or is stopped.
  const recovery = msg.role !== 'user' && msg.recovery && typeof msg.recovery === 'object'
    ? msg.recovery
    : null;
  // A live countdown, so "retrying in 3s" actually counts down instead of
  // repeating the number the plan was written with.
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!recovery || !recovery.delayMs) return undefined;
    const timer = setInterval(() => setTick((n) => n + 1), 500);
    return () => clearInterval(timer);
  }, [recovery]);
  const retryInSeconds = recovery && recovery.delayMs
    ? Math.max(0, Math.ceil(((recovery.at || 0) + recovery.delayMs - Date.now()) / 1000))
    : 0;
  // The plan's message carries "(attempt 2 of 6 in 3s)"; the bubble shows the
  // count and a live countdown separately, so the suffix is dropped here.
  const recoveryLabel = recovery
    ? String(recovery.message || 'Reconnecting…')
        .replace(/\s*\(attempt[^)]*\)\s*\.?$/, '')
        .trim() || 'Reconnecting…'
    : '';

  const stopRecovery = () => {
    closeMenu();
    if (msg?.id && onStopRecovery) onStopRecovery(msg.id);
  };

  const copyDiagnostic = async () => {
    if (!diagnosticReport) return;
    try {
      await navigator.clipboard.writeText(diagnosticReport);
      setDiagnosticCopied(true);
      clearTimeout(diagnosticTimer.current);
      diagnosticTimer.current = setTimeout(() => setDiagnosticCopied(false), 2000);
      showToast('Diagnostic copied');
    } catch {
      // Clipboard permission denied / insecure context: the <pre> below is
      // still manually selectable.
      showToast('Copy failed — select the text below to copy');
    }
  };

  // Event delegation to catch clicks on dynamically rendered copy buttons
  const handleMarkdownClick = (e) => {
    if (e.target && e.target.classList.contains('copy-code-btn')) {
      const btn = e.target;
      const codeToCopy = decodeURIComponent(btn.getAttribute('data-code') || '');
      
      navigator.clipboard.writeText(codeToCopy);
      
      btn.innerText = 'Copied!';
      setTimeout(() => {
        // Double check if element still exists
        if (btn) btn.innerText = 'Copy';
      }, 2000);
    }
  };

  const isUser = msg.role === 'user';
  const renderedMessage = renderMessageMarkdown(msg.content || '*(typing...)*');

  // Telegram-style time label ("05:35 AM") for the bubble meta row. Message
  // timestamps are stored as epoch milliseconds.
  const timeLabel = Number.isFinite(Number(msg.created_at))
    ? new Date(Number(msg.created_at)).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
      })
    : '';

  // Branch navigation for the visible header arrows (any theme other than
  // Telegram, which keeps branch navigation out of its menu on purpose).
  const branchNavigation = siblings.length > 1 && (
    <ButtonGroup size="sm">
      <Button variant="outline-secondary" disabled={index === 0} onClick={() => switchBranch(siblings[index - 1].id)}>&#8592;</Button>
      <Button variant="outline-secondary" disabled className="text-dark border-secondary px-2">{index + 1}/{siblings.length}</Button>
      <Button variant="outline-secondary" disabled={index === siblings.length - 1} onClick={() => switchBranch(siblings[index + 1].id)}>&#8594;</Button>
    </ButtonGroup>
  );

  // User turns ("You") render as a full-bleed white band that spans the entire
  // width of the conversation pane. The band is the outer element and the
  // readable column is nested inside it, so the text stays aligned with the
  // bot replies while the white background runs edge to edge.
  return (
    <div className={`message-row ${isUser ? 'message-row-user' : 'message-row-assistant'}`}>
      <div className="message-row-inner">
        <Card
          className={`message-card mb-0 border-0 ${
            isUser ? 'message-card-user bg-white' : 'message-card-assistant bg-transparent shadow-none'
          }${isEditing ? ' is-editing' : ''}`}
          onContextMenu={openContextMenu}
          onPointerDown={(e) => { lastPointerType.current = e.pointerType || 'mouse'; }}
          onClick={handleMessageClick}
        >
          {/* Sticky at the top of the chat pane. Opaque bg so body text
              does not show through while the header is pinned. */}
          <Card.Header
            className={`message-header d-flex justify-content-between align-items-center gap-2 border-0 ${
              isUser ? 'bg-white' : 'bg-light'
            }`}
          >
            {/* A bot message shows the model that produced it (stored on the
                message itself), not the model currently selected in settings —
                the model can change between messages. Older messages saved
                before per-message models fall back to the current model name. */}
            <strong className="text-secondary text-truncate">
              {isUser ? 'You' : (msg.model || modelName)}
            </strong>

            {/* Every appearance except Telegram keeps the actions pinned to the
                top of the message; Telegram shows them in the popup menu. */}
            {!isTelegram && (
              <div className="message-actions d-flex align-items-center gap-2 flex-shrink-0">
                {branchNavigation}
                {!isEditing && (
                  <ButtonGroup size="sm">
                    <Button variant="outline-secondary" onClick={() => handleCopy(msg.content)}>Copy</Button>
                    {!readOnly && (
                      <>
                        <Button variant="outline-secondary" onClick={() => onEdit && onEdit(msg)}>Edit</Button>
                        <Button variant="outline-secondary" onClick={() => handleBranch(msg.id)}>Branch</Button>
                        <Button variant="outline-danger" onClick={() => deleteMessage(msg.id)}>Delete</Button>
                      </>
                    )}
                  </ButtonGroup>
                )}
              </div>
            )}
          </Card.Header>

          <Card.Body onClick={handleMarkdownClick}>
            {renderedMessage.type === 'text' ? (
              <>
                {/* The whole message could not be rendered, so it is shown
                    as its original source. Say why, and set the text in a
                    different face (see .message-plain-text) so it is not
                    mistaken for a normally rendered reply. */}
                <div className="message-render-error" role="note">
                  {renderedMessage.reason === 'katex'
                    ? 'KaTeX parse error — showing the raw message.'
                    : 'Markdown parse error — showing the raw message.'}
                </div>
                <div className="markdown-body message-plain-text fs-5" style={{ fontSize: '1.1rem' }}>
                  {renderedMessage.content}
                </div>
              </>
            ) : (
              <div
                className="markdown-body fs-5"
                style={{ fontSize: '1.1rem' }}
                dangerouslySetInnerHTML={{ __html: renderedMessage.content }}
              />
            )}
            {recovery && (
              <div className="message-recovery" role="status" aria-live="polite">
                <span className="message-recovery-dot" aria-hidden="true" />
                <span className="message-recovery-text">
                  {retryInSeconds > 0
                    ? `${recoveryLabel} — retrying in ${retryInSeconds}s`
                    : recoveryLabel}
                </span>
                <span className="message-recovery-count">
                  {recovery.attempt}/{recovery.total}
                </span>
                {onStopRecovery && (
                  <button
                    type="button"
                    className="btn btn-sm btn-link message-recovery-stop"
                    onClick={stopRecovery}
                  >
                    Stop
                  </button>
                )}
              </div>
            )}
            {diagnostic && (
              <div className="message-diagnostic" role="note" aria-label="Send failure diagnostic">
                <div className="message-diagnostic-head">
                  <span className="message-diagnostic-title">
                    ⚠️ Diagnostic{diagnostic.stage ? ` — ${diagnostic.stage}` : ''}
                    {diagnostic.status != null ? ` · HTTP ${diagnostic.status}` : ''}
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm btn-outline-secondary message-diagnostic-copy"
                    onClick={copyDiagnostic}
                  >
                    {diagnosticCopied ? 'Copied!' : 'Copy diagnostic'}
                  </button>
                </div>
                {diagnostic.hint && <p className="message-diagnostic-hint">{diagnostic.hint}</p>}
                <details className="message-diagnostic-details" open>
                  <summary className="message-diagnostic-summary">Full report (copy this)</summary>
                  <pre className="message-diagnostic-report">{diagnosticReport}</pre>
                </details>
              </div>
            )}
            {timeLabel && <span className="message-time">{timeLabel}</span>}
          </Card.Body>
        </Card>
      </div>

      {/* Telegram-style message actions: same work, no permanent action row. */}
      {isTelegram && menu && (
        <MessageMenu anchor={menu} onClose={closeMenu}>
          <button
            type="button"
            role="menuitem"
            className="tg-menu-item"
            onClick={() => { closeMenu(); copyMessage(); }}
          >
            <MenuIcon name="copy" />
            Copy
          </button>

          {diagnostic && (
            <button
              type="button"
              role="menuitem"
              className="tg-menu-item"
              onClick={() => { closeMenu(); copyDiagnostic(); }}
            >
              <MenuIcon name="copy" />
              Copy diagnostic
            </button>
          )}

          {recovery && onStopRecovery && (
            <button
              type="button"
              role="menuitem"
              className="tg-menu-item"
              onClick={stopRecovery}
            >
              <MenuIcon name="delete" />
              Stop retrying
            </button>
          )}

          {!readOnly && (
            <button
              type="button"
              role="menuitem"
              className="tg-menu-item"
              onClick={() => { closeMenu(); onEdit && onEdit(msg); }}
            >
              <MenuIcon name="edit" />
              Edit
            </button>
          )}

          {!readOnly && (
            <button
              type="button"
              role="menuitem"
              className="tg-menu-item"
              onClick={() => { closeMenu(); handleBranch(msg.id); }}
            >
              <MenuIcon name="branch" />
              Branch
            </button>
          )}

          {!readOnly && (
            <>
              <div className="tg-menu-sep" />
              <button
                type="button"
                role="menuitem"
                className="tg-menu-item tg-menu-item-danger"
                onClick={() => { closeMenu(); deleteMessage(msg.id); }}
              >
                <MenuIcon name="delete" />
                Delete
              </button>
            </>
          )}
        </MessageMenu>
      )}

      {isTelegram && toast && createPortal(
        <div className="tg-toast" role="status">{toast}</div>,
        document.body
      )}
    </div>
  );
}
