'use strict';

/**
 * Windows toast notifications, with no native dependency: a short-lived
 * Windows PowerShell uses the WinRT toast API. Toasts are shown under
 * PowerShell's app id, which is registered on every Windows install.
 */
const { spawn } = require('child_process');

const APP_ID = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';

function xmlEscape(s) {
  return String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
}

function toastXml(title, body) {
  return '<toast><visual><binding template="ToastGeneric">' +
    `<text>${xmlEscape(title)}</text><text>${xmlEscape(body)}</text>` +
    '</binding></visual><audio src="ms-winsoundevent:Notification.Default"/></toast>';
}

function script(title, body) {
  // single-quoted PowerShell strings: only ' needs escaping (as '')
  const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
  return [
    "$ErrorActionPreference = 'Stop'",
    '[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]',
    '[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]',
    '$x = New-Object Windows.Data.Xml.Dom.XmlDocument',
    `$x.LoadXml(${q(toastXml(title, body))})`,
    '$t = New-Object Windows.UI.Notifications.ToastNotification $x',
    `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier(${q(APP_ID)}).Show($t)`,
  ].join('\n');
}

/** Shows a toast. Never throws; failures are silent (e.g. notifications turned off). */
function toast(title, body) {
  if (process.platform !== 'win32') return;
  try {
    const encoded = Buffer.from(script(title, body), 'utf16le').toString('base64');
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      windowsHide: true, stdio: 'ignore', detached: false,
    });
    child.on('error', () => {});
    child.unref();
  } catch { /* ignore */ }
}

/**
 * Windows Terminal taskbar progress (OSC 9;4). Other terminals ignore it.
 *   'none' | 'busy' (indeterminate) | 'waiting' (paused, yellow) | 'error' (red)
 */
function taskbarSequence(state) {
  switch (state) {
    case 'busy': return '\x1b]9;4;3;0\x07';
    case 'waiting': return '\x1b]9;4;4;100\x07';
    case 'error': return '\x1b]9;4;2;100\x07';
    default: return '\x1b]9;4;0;0\x07';
  }
}

module.exports = { toast, toastXml, taskbarSequence, _script: script };
