const PYODIDE_BASE = 'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/';
const WORKSPACE_DIR = '/workspace';
const MAX_OUTPUT_CHARS = 100_000;

let pyodidePromise = null;
const loadedPackages = new Set();

let sleepView = null;
try {
  const mem = new WebAssembly.Memory({ shared: true, initial: 1, maximum: 1 });
  sleepView = new Int32Array(mem.buffer);
} catch {
  sleepView = null;
}

function workerSleepMs(ms) {
  if (ms <= 0) return;
  if (sleepView && typeof Atomics !== 'undefined' && typeof Atomics.wait === 'function') {
    try {
      Atomics.wait(sleepView, 0, 0, ms);
      return;
    } catch {
      // Fall through to monotonic wait.
    }
  }
  const end = performance.now() + ms;
  while (performance.now() < end) {
    // Busy-wait fallback inside worker thread (interruptible via worker.terminate()).
  }
}

function sanitizeRelPath(name) {
  const cleaned = String(name || 'main.py')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  const parts = cleaned.split('/').filter((part) => part && part !== '.' && part !== '..');
  return parts.length > 0 ? parts.join('/') : 'main.py';
}

function clearWorkspaceDir(FS, dir) {
  if (!FS.analyzePath(dir).exists) {
    FS.mkdir(dir);
    return;
  }
  for (const entry of FS.readdir(dir)) {
    if (entry === '.' || entry === '..') continue;
    const fullPath = `${dir}/${entry}`;
    const stat = FS.stat(fullPath);
    if (FS.isDir(stat.mode)) {
      clearWorkspaceDir(FS, fullPath);
      FS.rmdir(fullPath);
    } else {
      FS.unlink(fullPath);
    }
  }
}

function writeWorkspaceFiles(pyodide, files) {
  const { FS } = pyodide;
  clearWorkspaceDir(FS, WORKSPACE_DIR);

  for (const file of files) {
    const rel = sanitizeRelPath(file.name);
    const segments = rel.split('/');
    let current = WORKSPACE_DIR;
    for (let i = 0; i < segments.length - 1; i++) {
      current = `${current}/${segments[i]}`;
      if (!FS.analyzePath(current).exists) {
        FS.mkdir(current);
      }
    }
    FS.writeFile(`${WORKSPACE_DIR}/${rel}`, file.code, { encoding: 'utf8' });
  }
}

function formatPythonError(err) {
  const raw = err && typeof err === 'object' && 'message' in err ? String(err.message) : String(err);
  const wsIndex = raw.indexOf(`  File "${WORKSPACE_DIR}/`);
  if (wsIndex !== -1) {
    return `Traceback (most recent call last):\n${raw.slice(wsIndex).replaceAll(`${WORKSPACE_DIR}/`, '')}`;
  }
  const execIndex = raw.indexOf('  File "<exec>"');
  if (execIndex !== -1) {
    return `Traceback (most recent call last):\n${raw.slice(execIndex)}`;
  }
  return raw;
}

async function ensurePyodide(id, packages) {
  if (!pyodidePromise) {
    self.postMessage({
      type: 'status',
      id,
      message: 'loading python runtime (first run only)...',
    });
    pyodidePromise = (async () => {
      const { loadPyodide } = await import(`${PYODIDE_BASE}pyodide.mjs`);
      const pyodide = await loadPyodide({ indexURL: PYODIDE_BASE });

      // Patch time.sleep so stdout flushes before pausing and sleeps work
      // inside a Web Worker even without cross-origin isolation headers.
      pyodide.globals.set('__worker_sleep_ms', workerSleepMs);
      pyodide.runPython(`
import sys, time

def _pyodide_sleep(seconds, _sleep=__worker_sleep_ms):
    sys.stdout.flush()
    sys.stderr.flush()
    if seconds > 0:
        _sleep(float(seconds) * 1000.0)

time.sleep = _pyodide_sleep
del _pyodide_sleep, __worker_sleep_ms
`);

      return pyodide;
    })().catch((err) => {
      pyodidePromise = null;
      throw err;
    });
  }

  const pyodide = await pyodidePromise;

  const missing = (packages || []).filter((pkg) => pkg && !loadedPackages.has(pkg));
  if (missing.length > 0) {
    self.postMessage({
      type: 'status',
      id,
      message: `loading ${missing.join(', ')}...`,
    });
    await pyodide.loadPackage(missing, {
      messageCallback: () => {},
    });
    for (const pkg of missing) loadedPackages.add(pkg);
  }

  return pyodide;
}

self.onmessage = async (event) => {
  const { type, id, code, files, entrypoint, packages } = event.data || {};
  if (type !== 'run') return;

  try {
    const pyodide = await ensurePyodide(id, packages);

    const normalizedFiles =
      Array.isArray(files) && files.length > 0
        ? files.map((file) => ({
            name: sanitizeRelPath(file.name),
            code: String(file.code ?? ''),
          }))
        : [{ name: sanitizeRelPath(entrypoint || 'main.py'), code: String(code ?? '') }];

    const safeEntry = sanitizeRelPath(entrypoint || normalizedFiles[0].name);
    const entryFile =
      normalizedFiles.find((file) => file.name === safeEntry) || normalizedFiles[0];
    const entryPath = `${WORKSPACE_DIR}/${entryFile.name}`;

    writeWorkspaceFiles(pyodide, normalizedFiles);

    const allSource = normalizedFiles.map((file) => file.code).join('\n');
    await pyodide.loadPackagesFromImports(allSource, {
      messageCallback: (msg) => {
        if (typeof msg === 'string' && msg.toLowerCase().startsWith('loading ')) {
          self.postMessage({ type: 'status', id, message: msg.toLowerCase() });
        }
      },
      errorCallback: () => {},
    });

    pyodide.runPython(`
def _prepare_workspace():
    import importlib, os, sys
    ws = "${WORKSPACE_DIR}"
    if ws not in sys.path:
        sys.path.insert(0, ws)
    elif sys.path[0] != ws:
        sys.path.remove(ws)
        sys.path.insert(0, ws)
    os.chdir(ws)
    for name, mod in list(sys.modules.items()):
        mod_file = getattr(mod, "__file__", None) or ""
        if mod_file.startswith(ws + "/"):
            del sys.modules[name]
    importlib.invalidate_caches()

_prepare_workspace()
del _prepare_workspace
`);

    let outputChars = 0;
    let truncated = false;
    const emitStream = (stream, line) => {
      if (truncated) return;
      const chunk = `${line}\n`;
      if (outputChars + chunk.length > MAX_OUTPUT_CHARS) {
        truncated = true;
        self.postMessage({
          type: 'stderr',
          id,
          text: '\n[output truncated after 100 KB]\n',
        });
        return;
      }
      outputChars += chunk.length;
      self.postMessage({ type: stream, id, text: chunk });
    };

    pyodide.setStdout({
      batched: (line) => emitStream('stdout', line),
    });
    pyodide.setStderr({
      batched: (line) => emitStream('stderr', line),
    });

    self.postMessage({ type: 'running', id });
    const startedAt = performance.now();

    const namespace = pyodide.globals.get('dict')();
    namespace.set('__name__', '__main__');
    namespace.set('__file__', entryPath);

    try {
      await pyodide.runPythonAsync(entryFile.code, {
        globals: namespace,
        filename: entryPath,
      });
    } finally {
      try {
        pyodide.runPython('import sys; sys.stdout.flush(); sys.stderr.flush()');
      } catch {
        // Ignore flush errors if interpreter is unwinding.
      }
      namespace.destroy();
    }

    const elapsedMs = Math.round(performance.now() - startedAt);
    self.postMessage({ type: 'done', id, elapsedMs });
  } catch (err) {
    self.postMessage({ type: 'error', id, message: formatPythonError(err) });
  }
};
