export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cached = await env.CACHE.get(url.pathname);
    if (cached) return new Response(cached);
    return Response.json({ ok: true, environment: env.ENVIRONMENT, path: url.pathname });
  },
};
