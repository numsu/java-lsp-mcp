import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

export async function mavenEnvironment(reload: boolean, settingsPath = join(homedir(), ".m2", "settings.xml")): Promise<NodeJS.ProcessEnv> {
  const settings = await readFile(settingsPath, "utf8").catch(() => "");
  const names = [...new Set([...settings.matchAll(/\$\{env\.([A-Za-z_][A-Za-z_0-9]*)\}/gu)].map(match => match[1]!))];
  // Keep Java launcher and Eclipse wiring under the supervisor's control.
  const allowed = names.filter(name => !/^(?:JAVA_HOME|JAVA_TOOL_OPTIONS|JDK_JAVA_OPTIONS|_JAVA_OPTIONS|IBM_JAVA_OPTIONS|OPENJ9_JAVA_OPTIONS|CLASSPATH|PATH|SYSTEMROOT|HOME|USERPROFILE|LANG|JDTLS_.*|LD_.*|DYLD_.*)$/iu.test(name));
  const values = Object.fromEntries(allowed.map(name => [name, process.env[name]]));
  if (process.platform !== "win32" || !allowed.length) return values;
  const lookup = reload ? allowed : allowed.filter(name => values[name] === undefined);
  if (!lookup.length) return values;
  const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const command = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $values = @{}; foreach ($name in '${lookup.join("','")}') { $value = [Environment]::GetEnvironmentVariable($name, 'User'); if ($null -eq $value) { $value = [Environment]::GetEnvironmentVariable($name, 'Machine') }; if ($null -ne $value) { $values[$name] = $value } }; ConvertTo-Json -Compress -InputObject $values`;
  // The subprocess output contains credentials. Never include it in a log or an error.
  const persisted = await execute(powershell, ["-NoProfile", "-NonInteractive", "-Command", command], { windowsHide: true, timeout: 5_000 })
    .then(({ stdout }) => JSON.parse(stdout) as Record<string, string>).catch(() => ({}));
  return { ...values, ...persisted };
}
