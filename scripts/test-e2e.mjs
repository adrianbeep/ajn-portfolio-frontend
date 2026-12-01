#!/usr/bin/env node
/**
 * Corre los tests end-to-end de punta a punta.
 *
 * El sitio se construye UNA vez contra el stub y después se sirve: la suite
 * reutiliza el mismo `dist/`. Reconstruir por test volvería la suite tan
 * lenta que dejaría de correrla en local.
 *
 *   pnpm test:e2e:build
 *
 * Es lo que corre el CI. Para correrla contra un sitio ya construido:
 *
 *   pnpm build && pnpm test:e2e
 */

import { spawn } from "node:child_process";
import net from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");

/**
 * El puerto del stub del e2e.
 *
 * Es propio a propósito: el 5239 es el puerto de la API por convención del
 * proyecto (el backend real con `dotnet run` y el stub que usa el dev
 * server), y el e2e necesita una API que controle él, porque mide
 * cuántos requests le hace el build. Compartiendo el puerto, con la API
 * real levantada el stub no podía tomarlo y el build se medía contra la
 * API real.
 *
 * `STUB_PORT` sigue mandando: el `Dockerfile` lo fija en 5239 adentro
 * del contenedor, donde el puerto está libre y el stub muere con el build.
 */
const STUB_PORT = Number(process.env.STUB_PORT ?? 5339);
const SITE_URL = process.env.SITE_URL ?? "https://ajn-portfolio.vercel.app";

/**
 * El estado del proceso del stub.
 *
 * Vive acá porque lo necesitan dos funciones: la que lo arranca y la que
 * espera que responda.
 */
let stub = null;
let stubExit = null;
let stubStderr = "";

/**
 * Cómo invocar pnpm.
 *
 * `pnpm` es un shim: en Windows es un `.cmd` y Node no lo puede ejecutar
 * sin pasar por `cmd.exe`, así que el spawn va con `shell: true` (en Linux
 * y macOS el shell es `/bin/sh` y el comportamiento es el mismo).
 * `PNPM_BIN` permite apuntar a otro binario sin tocar el código.
 *
 * El comando va entero como un string y no como `command` + `args`: con
 * `shell: true` y argumentos sueltos, Node avisa (DEP0190) de que no los
 * escapa. Acá no hay entrada de usuario en el comando, pero tampoco hace
 * falta que el log se llene de avisos.
 */
const PNPM_BIN = process.env.PNPM_BIN ?? "pnpm";

function run(command, options = {}) {
  const { env: extraEnv, ...rest } = options;

  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      cwd: repoRoot,
      stdio: "inherit",
      // El shim de pnpm es un `.cmd` en Windows: sin shell, Node no lo
      // puede ejecutar. En Linux y macOS el shell es `/bin/sh`.
      shell: true,
      // El env se arma acá y no se sobreescribe después: si `options` trajera
      // un `env` crudo, el PATH se perdería y `spawn` no encontraría pnpm.
      env: { ...process.env, ...extraEnv },
      ...rest,
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} salió con código ${code}`));
    });
  });
}

/**
 * ¿Está libre el puerto?
 *
 * Un `listen` falla con EADDRINUSE si el puerto ya lo tiene alguien. Es la
 * única forma de saberlo sin interrogar al proceso que lo ocupa: puede no
 * ser HTTP.
 *
 * El bind es en `0.0.0.0` porque es lo que hace el stub: si el check
 * dice que el puerto está libre, el stub puede tomarlo.
 */
function isPortFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => server.close(() => resolve(true)));
    server.listen(port, "0.0.0.0");
  });
}

/**
 * Un puerto libre a partir del pedido.
 *
 * Sirve para sugerir en el error un puerto que de verdad sirva: "corré con
 * STUB_PORT=<otro>" sin decir cuál es un consejo inútil.
 */
async function findFreePort(from) {
  for (let port = from; port < from + 20; port += 1) {
    if (await isPortFree(port)) return port;
  }
  return null;
}

/**
 * El /health del proceso que tiene el puerto, si responde.
 */
async function probeHealth() {
  try {
    const response = await fetch(`http://127.0.0.1:${STUB_PORT}/health`, {
      signal: AbortSignal.timeout(2000),
    });
    if (!response.ok) return { error: `responde HTTP ${response.status} en /health` };
    return await response.json();
  } catch {
    return { error: "no responde HTTP en /health" };
  }
}

/**
 * Describe al proceso que responde en el puerto.
 *
 * El stub responde /health con su pid. La API real responde
 * {status, database} y ningún pid: esa diferencia es la que permite decir
 * "bajá la API real" en vez de un "pid ?" que no dice nada.
 */
function describeHealth(health) {
  if (!health) return "no responde /health";
  if (typeof health.pid === "number") return `es otro stub del proyecto (pid ${health.pid})`;
  if (health.database) return `es la API real del backend (${health.status}, database: ${health.database})`;
  return `responde ${JSON.stringify(health)}`;
}

/**
 * El mensaje del conflicto de puerto.
 *
 * El e2e mide los requests que el build le hace a la API: por eso necesita
 * una API propia. Si el puerto lo tiene otro proceso, el build se mediría
 * contra una API que este script no controla, y el error tiene que decir
 * qué hacer.
 */
function portConflictMessage(holder, alternativePort) {
  const suggestion = alternativePort ? `STUB_PORT=${alternativePort}` : "STUB_PORT=<otro puerto>";
  return (
    `El puerto ${STUB_PORT} lo está usando otro proceso y el stub del e2e no puede tomarlo.\n\n` +
    `Lo que responde en ese puerto: ${holder}.\n\n` +
    `El e2e necesita una API propia: mide cuántos requests le hace el build, ` +
    `así que no puede medir contra un proceso que este script no controla.\n\n` +
    `Bajá lo que ocupe el puerto, o corré con otro:\n` +
    `    ${suggestion} pnpm test:e2e:build`
  );
}

async function waitForStub() {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    // Si el stub murió, esperar hasta el deadline no dice nada: el error
    // tiene que decir la causa.
    if (stubExit) {
      const cause = stubStderr.trim();
      throw new Error(
        `El stub API murió antes de responder (código ${stubExit.code}).` + (cause ? `\n${cause}` : ""),
      );
    }
    try {
      const response = await fetch(`http://127.0.0.1:${STUB_PORT}/health`, {
        signal: AbortSignal.timeout(2000),
      });
      if (response.ok) return await response.json();
    } catch {
      // Todavía no arrancó.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`El stub API no respondió en el puerto ${STUB_PORT}.`);
}

/**
 * El stub tiene que ser el que levantó este script.
 *
 * Si el puerto ya estaba ocupado, el proceso que responde es otro (un dev
 * server, por ejemplo) y el build se estaría midiendo contra una API que
 * este script no controla. Sin esta comprobación, el script sigue como si
 * nada y las estadísticas son de otro proceso.
 */
async function assertOwnStub(health) {
  if (health?.pid !== stub?.pid) {
    const alternative = await findFreePort(STUB_PORT + 1);
    throw new Error(portConflictMessage(describeHealth(health), alternative));
  }
}

/**
 * Empieza la cuenta de requests desde cero.
 *
 * Los contadores son del stub, no del build: un dev server corriendo contra
 * el mismo stub los ensucia y el build parece haber pedido la misma URL
 * varias veces.
 */
async function resetRequestCounts() {
  const response = await fetch(`http://127.0.0.1:${STUB_PORT}/__stats/reset`, {
    method: "POST",
  });

  if (!response.ok) {
    throw new Error(`El stub no pudo resetear las estadísticas (${response.status}).`);
  }
}

/**
 * Comprueba que el build no pidió ninguna URL más de una vez.
 *
 * El detalle de cada proyecto se pide una vez por proyecto: es lo que
 * genera la ruta de detalle. Lo que NO puede pasar es que el listado pida
 * el detalle de cada tarjeta (un N+1), porque entonces cada slug se
 * pediría dos veces. El contador del stub lo delata.
 */
async function assertNoRepeatedRequests() {
  const response = await fetch(`http://127.0.0.1:${STUB_PORT}/__stats`);
  if (!response.ok) {
    throw new Error(`El stub no devolvió las estadísticas de requests (${response.status}).`);
  }

  const stats = await response.json();
  const entries = Object.entries(stats).sort(([a], [b]) => a.localeCompare(b));

  console.log("\n→ Requests a la API durante el build:\n");
  for (const [url, count] of entries) {
    console.log(`   ${count}x  ${url}`);
  }
  console.log("");

  const repeated = entries.filter(([, count]) => count > 1);
  if (repeated.length > 0) {
    const detail = repeated.map(([url, count]) => `${count}x ${url}`).join(", ");
    throw new Error(`El build pidió más de una vez la misma URL: ${detail}.`);
  }
}

/**
 * Levanta el stub en un proceso aparte.
 *
 * `stderr` se captura para poder decir por qué no arrancó: el stub muere
 * con EADDRINUSE si el puerto está tomado, y sin eso el script se enteraba
 * veinte segundos después con un "no respondió" que no decía la causa.
 */
function startStub() {
  stub = spawn(
    process.execPath,
    [join(repoRoot, "stub", "server.mjs"), "--port", String(STUB_PORT)],
    {
      cwd: repoRoot,
      stdio: ["ignore", "ignore", "pipe"],
    },
  );

  stub.stderr?.on("data", (chunk) => {
    stubStderr += chunk.toString();
  });
  stub.on("exit", (code, signal) => {
    stubExit = { code, signal };
  });

  return stub;
}

let failed = false;
try {
  // El puerto tiene que estar libre antes de arrancar el stub: si no, el
  // stub muere con EADDRINUSE y el script seguiría midiendo los requests
  // del build contra el proceso que ya estaba ahí.
  if (!(await isPortFree(STUB_PORT))) {
    const probe = await probeHealth();
    const holder = probe.error ?? describeHealth(probe);
    const alternative = await findFreePort(STUB_PORT + 1);
    throw new Error(portConflictMessage(holder, alternative));
  }

  startStub();

  const health = await waitForStub();
  await assertOwnStub(health);

  await resetRequestCounts();

  console.log(`\n→ Construyendo el sitio contra el stub (${STUB_PORT})...\n`);

  await run(`${PNPM_BIN} build`, {
    env: {
      PUBLIC_API_BASE_URL: `http://127.0.0.1:${STUB_PORT}`,
      SITE_URL,
      PNPM_BIN,
    },
  });

  await assertNoRepeatedRequests();

  console.log(`\n→ Corriendo los tests e2e...\n`);
  await run(`${PNPM_BIN} exec playwright test`, { env: { PNPM_BIN } });
} catch (error) {
  failed = true;
  console.error(error instanceof Error ? error.message : error);
} finally {
  stub?.kill();
}

process.exit(failed ? 1 : 0);
