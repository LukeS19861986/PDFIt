/* WASM Zoo QPDF browser runtime. Upstream qpdf CLI wrapper. */
(() => {
  "use strict";
  const WORKER_SOURCE = String.raw`
    "use strict";
    const nodePort = typeof importScripts === "undefined" ? require("node:worker_threads").parentPort : null;
    const port = nodePort || self;
    let factory, binary, compiled;
    let fatalPosted = false;
    const postFatal = (error, fallback = "qpdf worker failed.", files = []) => {
      if (fatalPosted) return;
      fatalPosted = true;
      const transfer = files.map((file) => file.data);
      port.postMessage({ type: "error", name: error?.name || "Error", message: error?.message || String(error || fallback), stack: error?.stack || "", files }, transfer);
    };
    if (!nodePort) {
      self.addEventListener("error", (event) => { postFatal(event.error, event.message || "qpdf worker failed to initialize."); event.preventDefault(); });
      self.addEventListener("unhandledrejection", (event) => { postFatal(event.reason, "qpdf worker promise rejected unexpectedly."); event.preventDefault(); });
    }
    const ensureParent = (FS, path) => { const i = path.lastIndexOf("/"); if (i <= 0) return; try { FS.mkdirTree(path.slice(0, i)); } catch (_) {} };
    const mountRoot = "/.qpdf-" + crypto.getRandomValues(new Uint32Array(2)).join("-");
    const stageInputs = async ({ FS, WORKERFS }, files, args, inputMode, reportInputs) => {
      const canMount = WORKERFS && typeof FileReaderSync === "function";
      const replace = args.includes("--replace-input");
      const mounted = [];
      for (const file of files) {
        const blob = file.data instanceof Blob;
        const size = blob ? file.data.size : file.data.byteLength;
        const mount = blob && (inputMode === "workerfs" ||
          (inputMode === "auto" && canMount && !replace && size >= 8 * 1024 * 1024));
        ensureParent(FS, file.name);
        if (mount) {
          if (!canMount) throw new Error("WORKERFS requires a compatible QPDF core and FileReaderSync.");
          if (replace) throw new Error("WORKERFS is read-only. Use memfs for --replace-input.");
          mounted.push({ name: String(mounted.length), data: file.data, path: file.name });
        } else {
          const bytes = new Uint8Array(blob ? await file.data.arrayBuffer() : file.data);
          FS.writeFile(file.name, bytes, { canOwn: true });
        }
        if (reportInputs) port.postMessage({ type: "input", name: file.name, size, mode: mount ? "workerfs" : "memfs" });
      }
      if (mounted.length) {
        // Keep user directories writable and ignore the original File names.
        // Each invocation gets a new Wasm instance and filesystem.
        FS.mkdir(mountRoot);
        FS.mount(WORKERFS, { blobs: mounted }, mountRoot);
        for (const file of mounted) FS.symlink(mountRoot + "/" + file.name, file.path);
      }
      files.length = 0;
    };
    const walkFiles = (FS, root) => {
      const out = [];
      const walk = (dir) => { let names; try { names = FS.readdir(dir); } catch (_) { return; }
        for (const name of names) { if (name === "." || name === "..") continue; const full = dir === "/" ? "/" + name : dir.replace(/\/$/, "") + "/" + name;
          if (full === mountRoot) continue;
          let stat; try { stat = FS.stat(full); } catch (_) { continue; } if (FS.isDir(stat.mode)) walk(full); else if (FS.isFile(stat.mode)) out.push(full); }
      }; walk(root); return out;
    };
    const execute = async ({ coreJsUrl, wasmBytes, args, files, outputs, collectDirs, dirs, inputMode, reportInputs, reportLogs }) => {
      const recentLogs = [], stdoutLines = [], stderrLines = [];
      const sendLog = (stream, message) => {
        const text = String(message);
        recentLogs.push(stream + ": " + text);
        if (recentLogs.length > 100) recentLogs.shift();
        (stream === "stdout" ? stdoutLines : stderrLines).push(text);
        if (reportLogs) port.postMessage({ type: "log", stream, message: text });
      };
      let core = null;
      const collectRequestedFiles = () => { if (!core) return []; const names = new Set(outputs); for (const dir of collectDirs) for (const name of walkFiles(core.FS, dir)) names.add(name); const result = [];
        for (const name of names) {
          try {
            // FS.readFile already returns independent bytes. Transfer them once.
            const bytes = core.FS.readFile(name);
            const data = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
              ? bytes.buffer : bytes.slice().buffer;
            result.push({ name, data });
          } catch (error) {
            if (error instanceof RangeError) throw error;
          }
        }
        return result;
      };
      try {
        if (!factory) {
          if (nodePort) factory = require(require("node:url").fileURLToPath(coreJsUrl));
          else {
            importScripts(coreJsUrl);
            factory = self.createQpdfCore;
          }
          if (typeof factory !== "function") throw new Error("createQpdfCore factory was not found.");
          binary = new Uint8Array(wasmBytes);
        }
        // Older self-hosted cores ignore instantiateWasm and use wasmBinary.
        core = await factory({
          wasmBinary: binary, thisProgram: "qpdf", noInitialRun: true,
          locateFile: (name) => new URL(name, coreJsUrl).href,
          print: (m) => sendLog("stdout", m), printErr: (m) => sendLog("stderr", m),
          instantiateWasm(imports, receive) {
            compiled ??= new WebAssembly.Module(binary);
            const instance = new WebAssembly.Instance(compiled, imports);
            receive(instance, compiled);
            return instance.exports;
          }
        });
        for (const dir of dirs) { try { core.FS.mkdirTree(dir); } catch (_) {} }
        await stageInputs(core, files, args, inputMode, reportInputs);
        let exitCode = 0;
        try { const value = core.callMain(args); if (typeof value === "number") exitCode = value; }
        catch (error) { if (typeof error?.status === "number") exitCode = error.status; else throw error; }
        const resultFiles = collectRequestedFiles(); const transfer = resultFiles.map((file) => file.data);
        // A rewrite can produce a valid PDF with warnings. Preserve the raw
        // status as well, since --requires-password gives 3 a different meaning.
        const failed = exitCode !== 0 && exitCode !== 3;
        const detail = failed && recentLogs.length ? "\nRecent CLI output:\n" + recentLogs.slice(-50).join("\n") : "";
        port.postMessage({
          type: "done", exitCode, files: resultFiles,
          error: failed ? "qpdf CLI exited with code " + exitCode + detail : null,
          stdout: stdoutLines.join("\n") + (stdoutLines.length ? "\n" : ""),
          stderr: stderrLines.join("\n") + (stderrLines.length ? "\n" : "")
        }, transfer);
      } catch (error) {
        // Avoid retrying a failed large output allocation.
        if (error instanceof RangeError) return postFatal(error);
        postFatal(error, "qpdf worker failed.", collectRequestedFiles());
      }
    };
    if (nodePort) nodePort.on("message", execute);
    else self.onmessage = event => execute(event.data);
  `;
  const prepareInput = (value) => {
    if (value instanceof Blob) return value;
    if (value instanceof ArrayBuffer) return value.slice(0);
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice().buffer;
    throw new TypeError("Input data must be Blob, File, ArrayBuffer, or TypedArray.");
  };
  const assertSupported = () => { if (typeof Worker === "undefined" || typeof WebAssembly === "undefined") throw new Error("WASM Zoo QPDF browser-full requires Web Workers and WebAssembly support."); };
  const browserPlatform = {
    createWorker() {
      const url = URL.createObjectURL(new Blob([WORKER_SOURCE], { type: "text/javascript" }));
      try { return new Worker(url); }
      finally { setTimeout(() => URL.revokeObjectURL(url), 0); }
    },
    async readWasm(url) {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`Failed to load QPDF WASM: ${response.status} ${response.statusText}`);
      return response.arrayBuffer();
    }
  };

  class QpdfRunner {
    constructor({ baseUrl, coreJsUrl, wasmUrl }, platform = browserPlatform) {
      this.platform = platform;
      this.baseUrl = new URL(baseUrl, platform === browserPlatform ? document.baseURI : undefined);
      this.coreJsUrl = new URL(coreJsUrl || "qpdf-core.js", this.baseUrl).href;
      this.wasmUrl = new URL(wasmUrl || "qpdf-core.wasm", this.baseUrl).href;
      this.wasm = null;
      this.idle = null;
      this.disposed = false;
    }
    async load() {
      if (this.disposed) throw new Error("qpdf runner has been disposed.");
      if (this.platform === browserPlatform) assertSupported();
      this.wasm ??= this.platform.readWasm(this.wasmUrl).catch(error => {
        this.wasm = null;
        throw error;
      });
      return this.wasm;
    }
    // Never put two jobs on the same worker. Keep at most one idle worker.
    release(worker) {
      worker.onmessage = null;
      worker.onerror = () => {
        if (this.idle === worker) this.dropIdle();
      };
      if (this.disposed || this.idle) return worker.terminate();
      this.idle = worker;
      worker.unref?.();
      this.expiry = setTimeout(() => this.dropIdle(), 30000);
      this.expiry.unref?.();
    }
    dropIdle() {
      clearTimeout(this.expiry);
      this.idle?.terminate();
      this.idle = null;
    }
    async exec(args = [], options = {}) {
      if (!Array.isArray(args)) throw new TypeError("args must be an array of CLI arguments.");
      const inputMode = options.inputMode ?? "auto";
      if (!["auto", "memfs", "workerfs"].includes(inputMode)) throw new TypeError("Invalid inputMode.");
      const wasm = await this.load();
      if (this.disposed) throw new Error("qpdf runner has been disposed.");
      const reportInputs = typeof options.onInput === "function";
      const reportLogs = typeof options.onLog === "function";
      const files = [], transfer = [];
      for (const file of Array.isArray(options.files) ? options.files : []) {
        if (!file?.name) throw new Error("Every input file needs a virtual filesystem path.");
        const data = prepareInput(file.data);
        files.push({ name: file.name, data });
        if (data instanceof ArrayBuffer) transfer.push(data);
      }
      const timeoutMs = Number(options.timeoutMs || 0);
      const wasmBytes = this.idle ? undefined : wasm;
      const worker = this.idle || this.platform.createWorker(WORKER_SOURCE);
      this.idle = null;
      clearTimeout(this.expiry);
      worker.ref?.();
      return new Promise((resolve, reject) => {
        let timer, settled = false;
        const finish = (error, result) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (error) {
            worker.onmessage = worker.onerror = null;
            worker.terminate();
            reject(error);
          } else {
            this.release(worker);
            resolve(result);
          }
        };
        if (Number.isFinite(timeoutMs) && timeoutMs > 0) timer = setTimeout(() => {
          const error = new Error(`qpdf CLI timed out after ${timeoutMs} ms`);
          error.name = "TimeoutError";
          finish(error);
        }, timeoutMs);
        worker.onmessage = ({ data: message }) => {
          try {
            if (message.type === "log") return options.onLog({ stream: message.stream, message: message.message });
            if (message.type === "input") {
              const { name, size, mode } = message;
              return options.onInput({ name, size, mode });
            }
            const files = message.files.map(file => ({ name: file.name, data: new Uint8Array(file.data) }));
            if (message.type === "error") {
              const error = new Error(message.message);
              error.name = message.name;
              error.stack = message.stack || error.stack;
              return finish(Object.assign(error, { files }));
            }
            const result = { exitCode: message.exitCode, stdout: message.stdout, stderr: message.stderr, files };
            finish(message.error && Object.assign(new Error(message.error), result), result);
          } catch (error) { finish(error); }
        };
        worker.onerror = event => finish(event.error || new Error(event.message || "qpdf worker failed."));
        try {
          worker.postMessage({
            coreJsUrl: this.coreJsUrl, wasmBytes, args: [...args], files, inputMode, reportInputs, reportLogs,
            outputs: Array.isArray(options.outputs) ? [...options.outputs] : [],
            collectDirs: Array.isArray(options.collectDirs) ? [...options.collectDirs] : [],
            dirs: Array.isArray(options.dirs) ? [...options.dirs] : []
          }, transfer);
        } catch (error) { finish(error); }
      });
    }
    dispose() {
      this.disposed = true;
      this.dropIdle();
      this.wasm = null;
    }
  }

  if (typeof module === "object" && module.exports) module.exports = { QpdfRunner };
  if (typeof window !== "undefined") {
    window.WasmZooQpdf = Object.freeze({
      loadHosted: options => new QpdfRunner(options),
      isSupported: () => typeof Worker !== "undefined" && typeof WebAssembly !== "undefined"
    });
  }
})();
