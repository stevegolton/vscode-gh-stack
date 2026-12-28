import { randomBytes } from 'crypto';
import * as vscode from 'vscode';
import { StackCommit } from './types';

export interface SquashPromptOptions {
  repoRoot: string;
  branchName: string;
  prevLabel: string;
  leftCommit: string;
  commits: StackCommit[];
}

interface WebviewIncomingMessage {
  type?: unknown;
  message?: unknown;
}

export class SquashCommitPromptManager implements vscode.Disposable {
  private readonly activePanels = new Map<string, vscode.WebviewPanel>();

  /**
   * Open a webview editor panel allowing the user to type a commit message and
   * either submit or abort the squash before any Git operations are performed.
   * Returns the entered commit message on submit, or undefined if aborted/closed.
   */
  public prompt(options: SquashPromptOptions): Promise<string | undefined> {
    const key = `${options.repoRoot}\0${options.branchName}`;
    const existing = this.activePanels.get(key);
    if (existing) {
      existing.reveal(vscode.ViewColumn.Active);
      return Promise.resolve(undefined);
    }

    return new Promise<string | undefined>((resolve) => {
      let settled = false;
      const finish = (result: string | undefined): void => {
        if (settled) {
          return;
        }
        settled = true;
        resolve(result);
      };

      const panel = vscode.window.createWebviewPanel(
        'gh-stack.squashCommitMessage',
        `Squash: ${options.branchName}`,
        vscode.ViewColumn.Active,
        {
          enableScripts: true,
          retainContextWhenHidden: true,
          localResourceRoots: [],
        }
      );

      this.activePanels.set(key, panel);
      panel.webview.html = buildSquashPromptHtml(panel.webview, options);

      const messageDisposable = panel.webview.onDidReceiveMessage((raw: unknown) => {
        const msg = raw as WebviewIncomingMessage | undefined;
        if (!msg || typeof msg !== 'object') {
          return;
        }

        if (msg.type === 'submit' && typeof msg.message === 'string' && msg.message.trim()) {
          finish(msg.message);
          panel.dispose();
        } else if (msg.type === 'abort') {
          finish(undefined);
          panel.dispose();
        }
      });

      const disposeDisposable = panel.onDidDispose(() => {
        messageDisposable.dispose();
        disposeDisposable.dispose();
        if (this.activePanels.get(key) === panel) {
          this.activePanels.delete(key);
        }
        finish(undefined);
      });
    });
  }

  public dispose(): void {
    for (const panel of this.activePanels.values()) {
      panel.dispose();
    }
    this.activePanels.clear();
  }
}

function buildDefaultCommitMessage(commits: StackCommit[]): string {
  return [...commits]
    .reverse()
    .map((commit) => {
      const subject = commit.subject.trim();
      const body = commit.body?.trim();
      if (subject && body) {
        return `${subject}\n\n${body}`;
      }
      return subject || body || '';
    })
    .filter(Boolean)
    .join('\n\n');
}

function buildSquashPromptHtml(webview: vscode.Webview, options: SquashPromptOptions): string {
  const nonce = randomBytes(16).toString('base64');
  const defaultMessage = buildDefaultCommitMessage(options.commits);
  const shortBase = options.leftCommit.slice(0, 7);
  const commitCount = options.commits.length;

  const commitRowsHtml = options.commits
    .map((commit) => {
      const shortSha = escapeHtml(commit.sha.slice(0, 7));
      const subject = escapeHtml(commit.subject || '(no commit message)');
      const meta = [commit.authorName, commit.authorRelativeDate]
        .filter(Boolean)
        .map(escapeHtml)
        .join(' • ');
      return `
        <li class="commit-item">
          <code class="commit-sha">${shortSha}</code>
          <span class="commit-subject">${subject}</span>
          ${meta ? `<span class="commit-meta">${meta}</span>` : ''}
        </li>
      `;
    })
    .join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}';" />
  <title>Squash Commits</title>
  <style nonce="${nonce}">
    :root {
      color-scheme: light dark;
    }

    body {
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
      color: var(--vscode-foreground);
      background-color: var(--vscode-editor-background);
      margin: 0;
      padding: 20px 24px;
      line-height: 1.5;
    }

    .container {
      max-width: 760px;
      margin: 0 auto;
    }

    h1 {
      font-size: 1.35em;
      font-weight: 600;
      margin: 0 0 6px 0;
    }

    .subtitle {
      color: var(--vscode-descriptionForeground);
      margin: 0 0 18px 0;
    }

    code {
      font-family: var(--vscode-editor-font-family);
      font-size: 0.92em;
    }

    label {
      display: block;
      font-weight: 600;
      margin-bottom: 6px;
    }

    textarea {
      box-sizing: border-box;
      width: 100%;
      min-height: 200px;
      padding: 10px 12px;
      font-family: var(--vscode-editor-font-family);
      font-size: var(--vscode-editor-font-size, 13px);
      line-height: 1.45;
      color: var(--vscode-input-foreground);
      background-color: var(--vscode-input-background);
      border: 1px solid var(--vscode-input-border, var(--vscode-panel-border));
      border-radius: 2px;
      resize: vertical;
    }

    textarea:focus {
      outline: 1px solid var(--vscode-focusBorder);
      border-color: var(--vscode-focusBorder);
    }

    .hint {
      color: var(--vscode-descriptionForeground);
      font-size: 0.9em;
      margin-top: 6px;
    }

    .error {
      color: var(--vscode-errorForeground);
      font-size: 0.92em;
      margin-top: 6px;
      min-height: 1.2em;
    }

    .actions {
      display: flex;
      gap: 10px;
      margin-top: 12px;
      margin-bottom: 24px;
    }

    button {
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
      padding: 6px 16px;
      border-radius: 2px;
      border: 1px solid transparent;
      cursor: pointer;
    }

    button:focus-visible {
      outline: 1px solid var(--vscode-focusBorder);
      outline-offset: 2px;
    }

    button.primary {
      background-color: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
    }

    button.primary:hover:not(:disabled) {
      background-color: var(--vscode-button-hoverBackground);
    }

    button.secondary {
      background-color: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
    }

    button.secondary:hover:not(:disabled) {
      background-color: var(--vscode-button-secondaryHoverBackground);
    }

    button:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }

    .commits-section {
      border-top: 1px solid var(--vscode-panel-border);
      padding-top: 16px;
    }

    .commits-section h2 {
      font-size: 1em;
      font-weight: 600;
      margin: 0 0 10px 0;
    }

    .commit-list {
      list-style: none;
      padding: 0;
      margin: 0;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .commit-item {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      gap: 8px;
    }

    .commit-sha {
      color: var(--vscode-descriptionForeground);
    }

    .commit-meta {
      color: var(--vscode-descriptionForeground);
      font-size: 0.9em;
    }
  </style>
</head>
<body>
  <div class="container">
    <h1>Squash ${commitCount} commits on <code>${escapeHtml(options.branchName)}</code></h1>
    <p class="subtitle">
      Base: <code>${escapeHtml(options.prevLabel)}</code> (<code>${escapeHtml(shortBase)}</code>).
      No Git changes will be made until you click Submit.
    </p>

    <label for="message">New commit message</label>
    <textarea id="message" rows="12" spellcheck="true" placeholder="Enter new commit message...">${escapeHtml(defaultMessage)}</textarea>
    <div id="error" class="error" role="alert"></div>
    <div class="hint">Tip: Press Ctrl+Enter (Cmd+Enter on macOS) to submit.</div>

    <div class="actions">
      <button id="submit" type="button" class="primary">Submit</button>
      <button id="abort" type="button" class="secondary">Abort</button>
    </div>

    <section class="commits-section">
      <h2>Commits to be squashed (${commitCount})</h2>
      <ul class="commit-list">
        ${commitRowsHtml}
      </ul>
    </section>
  </div>

  <script nonce="${nonce}">
    (function () {
      const vscode = acquireVsCodeApi();
      const textarea = document.getElementById('message');
      const submitBtn = document.getElementById('submit');
      const abortBtn = document.getElementById('abort');
      const errorEl = document.getElementById('error');

      function updateSubmitState() {
        const hasText = textarea.value.trim().length > 0;
        submitBtn.disabled = !hasText;
        if (hasText) {
          errorEl.textContent = '';
        }
      }

      function handleSubmit() {
        const message = textarea.value;
        if (!message.trim()) {
          errorEl.textContent = 'Commit message cannot be empty.';
          textarea.focus();
          return;
        }
        submitBtn.disabled = true;
        abortBtn.disabled = true;
        vscode.postMessage({ type: 'submit', message });
      }

      function handleAbort() {
        submitBtn.disabled = true;
        abortBtn.disabled = true;
        vscode.postMessage({ type: 'abort' });
      }

      textarea.addEventListener('input', updateSubmitState);
      textarea.addEventListener('keydown', (event) => {
        if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
          event.preventDefault();
          handleSubmit();
        }
      });

      submitBtn.addEventListener('click', handleSubmit);
      abortBtn.addEventListener('click', handleAbort);

      updateSubmitState();
      textarea.focus();
      textarea.select();
    })();
  </script>
</body>
</html>`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
