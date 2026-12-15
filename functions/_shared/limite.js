/**
 * Límite de peticiones por conexión (IP), en AUTH_KV — restaurado el 15 dic 2026.
 *
 * Se quitó en abril porque el plan gratuito de KV daba 1,000 escrituras al día y se gastaban todas.
 * Desde el 15 dic 2026 la cuenta de Cloudflare está en Workers Paid (1 millón de escrituras al mes),
 * y ahora solo se cuenta en las rutas que se pueden abusar, no en todas.
 *
 * - Ventana de una hora. Clave: ratelimit:{ruta}:{huella de la IP}:{AAAA-MM-DDTHH}. La IP no se guarda
 *   tal cual: se guarda su huella (SHA-256 con la ruta, primeros 16 caracteres).
 * - Cada 429 suma a ratelimit_metric:{AAAA-MM-DD}:{ruta}, que lee /api/admin/ratelimit-stats.
 * - Falla abierto: si KV no responde, deja pasar (nunca tumba el sitio por esto).
 * - KV es «eventualmente consistente»: el conteo es aproximado en ráfagas. Sirve para frenar abuso,
 *   no para contar exacto.
 */

export const LIMITES_POR_HORA = {
  '/api/auth/magic-link': 10,       // manda correos: además del tope de 3 por correo cada 15 min
  '/api/newsletter/subscribe': 10,
  '/api/mapa-estelar/order': 20,
  '/api/geocode': 300,              // autocompletar de lugares (250 ms entre teclas); protege la cuenta con Nominatim
};

async function huella(texto) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(texto));
  return [...new Uint8Array(buf)].slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Devuelve una respuesta 429 si la conexión pasó su límite; si no, null (y cuenta esta petición). */
export async function limitePorIP(context, ruta) {
  const max = LIMITES_POR_HORA[ruta];
  const kv = context.env.AUTH_KV;
  if (!max || !kv) return null;
  try {
    const ip = context.request.headers.get('CF-Connecting-IP') || 'sin-ip';
    const ahora = new Date();
    const hora = ahora.toISOString().slice(0, 13);
    const clave = `ratelimit:${ruta}:${await huella(ruta + '|' + ip)}:${hora}`;
    const n = parseInt((await kv.get(clave)) || '0', 10) || 0;
    if (n >= max) {
      const metrica = `ratelimit_metric:${ahora.toISOString().slice(0, 10)}:${ruta}`;
      const m = parseInt((await kv.get(metrica)) || '0', 10) || 0;
      context.waitUntil(kv.put(metrica, String(m + 1), { expirationTtl: 30 * 86400 }).catch(() => {}));
      const faltan = 3600 - (ahora.getUTCMinutes() * 60 + ahora.getUTCSeconds());
      return Response.json(
        { ok: false, error: 'Demasiadas solicitudes. Intenta de nuevo más tarde.' },
        { status: 429, headers: { 'Retry-After': String(faltan) } },
      );
    }
    context.waitUntil(kv.put(clave, String(n + 1), { expirationTtl: 7200 }).catch(() => {}));
  } catch {
    // Falla abierto.
  }
  return null;
}
