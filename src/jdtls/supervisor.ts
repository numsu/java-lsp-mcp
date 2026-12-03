import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from "vscode-jsonrpc/node.js";
import type { Config } from "../config/config.js";
import type { Logger } from "../logging.js";
import { resolveRuntime, workspaceCacheDirectory } from "../runtime/resolver.js";
import { LspClient } from "./client.js";
import { mavenEnvironment } from "./maven-environment.js";
import { waitForRecoverableWorkspaceFailure, workspaceLogOffset } from "./workspace-recovery.js";

export class JdtSupervisor {
  readonly client: LspClient;
  private child?: ChildProcessWithoutNullStreams;
  private stopping = false;
  private restarts = 0;
  private restartingForMaven = false;
  private recoveredWorkspace = false;
  private dataDir = "";
  constructor(private readonly config: Config, private readonly logger: Logger) {
    this.client = new LspClient(undefined, config, logger, deadline => this.restartForMavenAuthentication(deadline));
  }
  async start(reloadMavenEnvironment = false, deadline = Date.now() + this.config.timeoutMs): Promise<void> {
    const runtime = resolveRuntime(this.config);
    this.dataDir = workspaceCacheDirectory(this.config);
    await mkdir(this.dataDir, { recursive: true });
    const logOffset = await workspaceLogOffset(this.dataDir);
    const args = [
      "-Declipse.application=org.eclipse.jdt.ls.core.id1", "-Dosgi.bundles.defaultStartLevel=4", "-Declipse.product=org.eclipse.jdt.ls.core.product",
      "-Dlog.level=WARNING", "-Djava.import.generatesMetadataFilesAtProjectRoot=false", ...(this.config.sourceEncoding ? [`-Dfile.encoding=${this.config.sourceEncoding}`] : []), `-Xmx${this.config.maxHeap}`,
      "--add-modules=ALL-SYSTEM", "--add-opens", "java.base/java.util=ALL-UNNAMED", "--add-opens", "java.base/java.lang=ALL-UNNAMED",
      "-jar", runtime.launcher, "-configuration", runtime.configuration, "-data", this.dataDir,
    ];
    const mavenEnv = this.config.trustWorkspace && !this.config.offline ? await mavenEnvironment(reloadMavenEnvironment) : {};
    if (this.stopping || Date.now() >= deadline) throw new Error("JDT LS start deadline expired or server is stopping");
    const env: NodeJS.ProcessEnv = { ...mavenEnv, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, LANG: process.env.LANG };
    const child = spawn(runtime.java, args, { stdio: ["pipe", "pipe", "pipe"], env }); this.child = child;
    child.stderr.on("data", chunk => this.logger.warn("JDT LS", String(chunk).trim()));
    const connection = createMessageConnection(new StreamMessageReader(child.stdout), new StreamMessageWriter(child.stdin));
    this.client.attach(connection); connection.listen();
    const recoveryController = new AbortController();
    const recovery = waitForRecoverableWorkspaceFailure(this.dataDir, logOffset, recoveryController.signal).then(found => {
      if (found) throw new RecoverableWorkspaceError();
      return new Promise<never>(() => {});
    });
    try { await Promise.race([this.client.initialize(pathToFileURL(this.config.workspace).href, process.pid, Math.max(1, deadline - Date.now())), recovery]); }
    catch (error) {
      recoveryController.abort();
      connection.dispose();
      await terminate(child);
      if (error instanceof RecoverableWorkspaceError && !this.recoveredWorkspace) {
        this.recoveredWorkspace = true;
        this.logger.warn("Eclipse workspace metadata is inconsistent; rebuilding the JDT cache", { dataDir: this.dataDir });
        await rm(this.dataDir, { recursive: true, force: true });
        await this.start(reloadMavenEnvironment, deadline);
        return;
      }
      this.client.state = "failed"; this.client.statusMessage = error instanceof Error ? error.message : String(error); throw error;
    } finally { recoveryController.abort(); }
    if (child.exitCode === null) child.once("exit", (code, signal) => void this.onExit(child, code, signal));
    else void this.onExit(child, child.exitCode, child.signalCode);
  }
  private async restartForMavenAuthentication(deadline: number): Promise<void> {
    const child = this.child;
    if (!child || this.stopping) throw new Error("JDT LS is unavailable for Maven authentication retry");
    this.restartingForMaven = true;
    this.client.state = "starting";
    this.client.statusMessage = "Reloading Maven repository credentials";
    try {
      await this.client.shutdown(Math.max(1, Math.min(5_000, deadline - Date.now())));
      if (this.stopping) throw new Error("JDT LS stopped during Maven authentication retry");
      await terminate(child);
      await this.start(true, deadline);
    } finally { this.restartingForMaven = false; }
  }
  private async onExit(child: ChildProcessWithoutNullStreams, code: number | null, signal: NodeJS.Signals | null): Promise<void> {
    if (this.stopping || this.child !== child || this.restartingForMaven) return;
    this.logger.error("JDT LS exited", { code, signal });
    if (this.restarts++ < 1) { await new Promise(resolve => setTimeout(resolve, 500)); try { await this.start(); } catch (error) { this.client.state = "failed"; this.client.statusMessage = String(error); } }
    else { this.client.state = "failed"; this.client.statusMessage = `JDT LS repeatedly exited (${code ?? signal ?? "unknown"})`; }
  }
  async stop(): Promise<void> { this.stopping = true; await this.client.shutdown(); if (this.child && this.child.exitCode === null) { const child = this.child; child.kill(); await Promise.race([new Promise<void>(resolve => child.once("exit", () => resolve())), new Promise<void>(resolve => setTimeout(resolve, 2_000))]); } }
}

class RecoverableWorkspaceError extends Error {}

async function terminate(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill();
  if (child.exitCode === null && child.signalCode === null) await new Promise<void>(resolve => child.once("exit", () => resolve()));
}
