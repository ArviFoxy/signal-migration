// Drives a headless Chrome over its DevTools protocol, for the integration tests and the screen fixtures. No browser
// automation library is involved: Chrome is started with a debugging port, and commands go over one WebSocket.
// CHROME names the browser (default google-chrome-stable).

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const STARTUP_TIMEOUT_MS = 30_000;
const STDERR_LIMIT = 8192;

/**
 * Starts Chrome with a new profile. `send` sends one DevTools command and resolves to its answer; `onEvent` is
 * called with every event Chrome reports. `close` stops Chrome and removes the profile.
 */
export async function launchChrome() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-'));
  const binary = process.env.CHROME ?? 'google-chrome-stable';
  const chrome = spawn(
    binary,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let stderr = '';
  chrome.stderr?.setEncoding('utf8');
  chrome.stderr?.on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-STDERR_LIMIT);
  });
  let spawnError = null;
  chrome.once('error', (error) => {
    spawnError = error;
  });

  const cleanupFailed = async () => {
    if (chrome.exitCode === null && chrome.signalCode === null) {
      chrome.kill('SIGKILL');
      await new Promise((resolve) => chrome.once('exit', resolve));
    }
    await fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };

  let socket;
  try {
    const portFile = path.join(profile, 'DevToolsActivePort');
    const deadline = Date.now() + STARTUP_TIMEOUT_MS;
    let port = '';
    while (!port && Date.now() < deadline) {
      if (spawnError) throw spawnError;
      if (chrome.exitCode !== null || chrome.signalCode !== null) {
        throw new Error(
          `${binary} exited before opening DevTools (code ${chrome.exitCode}, signal ${chrome.signalCode})${stderr ? `:\n${stderr.trim()}` : ''}`,
        );
      }
      if (fs.existsSync(portFile)) {
        const line = fs.readFileSync(portFile, 'utf8').split('\n')[0]?.trim() ?? '';
        if (/^\d+$/.test(line)) port = line;
      }
      if (!port) await pause(50);
    }
    if (!port) {
      throw new Error(
        `${binary} did not write DevToolsActivePort within ${STARTUP_TIMEOUT_MS / 1000}s${stderr ? `:\n${stderr.trim()}` : ''}`,
      );
    }

    let wsUrl = '';
    while (!wsUrl && Date.now() < deadline) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/json/version`);
        if (response.ok) wsUrl = (await response.json()).webSocketDebuggerUrl ?? '';
      } catch {
        // Chrome may still be binding its HTTP debugging endpoint right after writing DevToolsActivePort.
      }
      if (!wsUrl) await pause(50);
    }
    if (!wsUrl) {
      throw new Error(
        `${binary} did not answer on DevTools port ${port} within ${STARTUP_TIMEOUT_MS / 1000}s${stderr ? `:\n${stderr.trim()}` : ''}`,
      );
    }

    socket = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = (event) => reject(new Error(`DevTools WebSocket failed: ${event.message ?? 'unknown error'}`));
    });
  } catch (error) {
    await cleanupFailed();
    throw error;
  }
  let lastId = 0;
  const pending = new Map();
  const listeners = new Set();
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    } else for (const listener of listeners) listener(message);
  };
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve) => {
      pending.set(++lastId, resolve);
      socket.send(JSON.stringify({ id: lastId, method, params, sessionId }));
    });
  return {
    send,
    onEvent: (listener) => listeners.add(listener),
    /** Opens a tab; see `openTab`. */
    openTab: () => openTab(send, (listener) => listeners.add(listener)),
    // Chrome and its helper processes can still write to the profile while shutting down, so the profile is removed
    // only after Chrome has exited, retrying if a helper is still finishing up.
    async close() {
      if (chrome.exitCode === null && chrome.signalCode === null) {
        await new Promise((resolve) => {
          const finish = () => {
            clearTimeout(forceKill);
            resolve();
          };
          chrome.once('exit', finish);
          const forceKill = setTimeout(() => chrome.kill(), 2000);
          if (socket.readyState === WebSocket.OPEN) {
            try {
              socket.send(JSON.stringify({ id: ++lastId, method: 'Browser.close', params: {} }));
            } catch {
              chrome.kill();
            }
          } else {
            chrome.kill();
          }
        });
      }
      socket.close();
      await fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

/**
 * Opens a tab and watches it. `errors` collects every uncaught error of the page and `failedRequests` every request
 * that did not load or that the server answered with a status of 400 or above; both keep growing while the tab lives.
 */
async function openTab(send, onEvent) {
  const { result: target } = await send('Target.createTarget', { url: 'about:blank' });
  const { result: attached } = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  const session = attached.sessionId;
  const errors = [];
  const failedRequests = [];
  const urls = new Map();
  onEvent((message) => {
    if (message.sessionId !== session) return;
    const { method, params } = message;
    if (method === 'Runtime.exceptionThrown')
      errors.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
    else if (method === 'Network.requestWillBeSent') urls.set(params.requestId, params.request.url);
    else if (method === 'Network.responseReceived' && params.response.status >= 400)
      failedRequests.push(`${params.response.status} ${params.response.url}`);
    else if (method === 'Network.loadingFailed' && !params.canceled)
      failedRequests.push(`${params.errorText} ${urls.get(params.requestId) ?? ''}`);
  });
  await send('Runtime.enable', {}, session);
  await send('Network.enable', {}, session);
  const command = (method, params = {}) => send(method, params, session);
  /** The value of a JavaScript expression in the page; a promise is awaited. */
  const evaluate = async (expression) =>
    (await command('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result?.result?.value;
  return {
    send: command,
    evaluate,
    errors,
    failedRequests,
    navigate: (url) => command('Page.navigate', { url }),
    /** Waits until `expression` is true in the page; false when it is not within the time limit. */
    async waitFor(expression, timeLimitMs = 5000) {
      for (const start = Date.now(); Date.now() - start < timeLimitMs; await pause(20)) {
        if (await evaluate(`Boolean(${expression})`)) return true;
      }
      return false;
    },
  };
}
