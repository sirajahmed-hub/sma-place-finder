import { spawn } from 'node:child_process';

/**
 * Turns off QuickEdit in the app's console window on Windows.
 *
 * With QuickEdit on (Windows' default), a click inside the black window
 * starts a text selection, and Windows then holds the next line the app
 * writes until Esc or Enter is pressed. The app writes as it works, so one
 * stray click stops everything: searches, saves and a batch left running.
 * On 7 December 2026 a freshly started app sat at no CPU, holding its port
 * and answering nothing, until it was restarted.
 *
 * A console's mode belongs to the console, so a PowerShell sharing this
 * window can change it; Node has no call of its own for it. Runs in the
 * background and ignores failure: the app works the same without it.
 */
export const QUICK_EDIT_OFF_SCRIPT = [
  "$k = Add-Type -Name C -Namespace W -PassThru -MemberDefinition '",
  '[DllImport("kernel32.dll")] public static extern System.IntPtr GetStdHandle(int h);',
  '[DllImport("kernel32.dll")] public static extern bool GetConsoleMode(System.IntPtr h, out uint m);',
  '[DllImport("kernel32.dll")] public static extern bool SetConsoleMode(System.IntPtr h, uint m);',
  "'",
  '$h = $k::GetStdHandle(-10); $m = [uint32]0',
  // 0x40 is QuickEdit; 0x80 (extended flags) must be set for it to change.
  'if ($k::GetConsoleMode($h, [ref]$m)) { [void]$k::SetConsoleMode($h, [uint32](($m -bor 0x80) -band (-bnot 0x40))) }',
].join('\n');

export function keepConsoleFromFreezing(): void {
  if (process.platform !== 'win32' || !process.stdin.isTTY) return;
  try {
    // Shares this console (no window of its own) and leaves stdin alone.
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', QUICK_EDIT_OFF_SCRIPT], {
      stdio: ['inherit', 'ignore', 'ignore'],
    });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    // No PowerShell: QuickEdit stays as Windows set it.
  }
}
