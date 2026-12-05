/**
 * Modo de render por ruta.
 *
 * El sitio público es estático: el HTML se hornea en el build y se sirve
 * desde archivos. Las rutas de administración se sirven en el servidor, en
 * cada request.
 *
 * La diferencia no es estética. El login tiene que setear una cookie
 * httpOnly desde el servidor: el browser no la acepta desde otro origen y
 * un build estático no tiene dónde ponerla. Por eso las rutas de admin
 * son on-demand.
 *
 * Y al revés: una ruta de admin prerenderizada publicaría el HTML del
 * panel en los archivos estáticos, donde cualquiera lo puede leer sin
 * pasar por la sesión.
 *
 * Estas comprobaciones existen para que la regla no dependa de la
 * disciplina de cada PR.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const PAGES_DIR = join(process.cwd(), "src", "pages");
const ADMIN_DIR = join(PAGES_DIR, "admin");

/** Extensiones que son rutas de Astro o endpoints. */
const ROUTE_EXTENSION = /\.(astro|ts|js|mjs)$/;

function listRoutes(dir: string): string[] {
  const found: string[] = [];

  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);

    if (statSync(full).isDirectory()) {
      found.push(...listRoutes(full));
      continue;
    }

    if (ROUTE_EXTENSION.test(entry)) found.push(full);
  }

  return found;
}

const routes = listRoutes(PAGES_DIR);
const adminRoutes = routes.filter((route) => route.startsWith(ADMIN_DIR));
const publicRoutes = routes.filter((route) => !route.startsWith(ADMIN_DIR));

/**
 * ¿La ruta se declara on-demand?
 *
 * Se busca la forma exacta que escribe Astro (`export const prerender =
 * false`), no cualquier mención de la palabra: un comentario que hable
 * del modo de render no cambia nada.
 */
function isOnDemand(route: string): boolean {
  return /export\s+const\s+prerender\s*=\s*false/.test(readFileSync(route, "utf8"));
}

describe("modo de render por ruta", () => {
  it("el sitio tiene rutas de administración", () => {
    expect(
      adminRoutes.length,
      "no hay ninguna ruta bajo src/pages/admin/: sin una, la regla de admin " +
        "no se está aplicando a nada",
    ).toBeGreaterThan(0);
  });

  it("toda ruta de administración se sirve en el servidor", () => {
    const offenders = adminRoutes
      .filter((route) => !isOnDemand(route))
      .map((route) => route.replace(`${PAGES_DIR}\\`, ""));

    expect(
      offenders,
      "Estas rutas de admin se prerenderizan, así que su HTML queda en los " +
        `archivos estáticos y se puede leer sin sesión:\n${offenders.join("\n")}\n\n` +
        "Agregá `export const prerender = false;` en cada una.",
    ).toEqual([]);
  });

  it("ninguna ruta pública deja de prerenderizarse", () => {
    const offenders = publicRoutes
      .filter((route) => isOnDemand(route))
      .map((route) => route.replace(`${PAGES_DIR}\\`, ""));

    expect(
      offenders,
      "Estas rutas públicas se sirven en el servidor. El sitio público es " +
        "estático a propósito: el HTML se hornea en el build y se sirve " +
        `desde archivos.\n${offenders.join("\n")}`,
    ).toEqual([]);
  });
});
