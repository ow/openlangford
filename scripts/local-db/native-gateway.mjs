// The Supabase API port for the Docker-free local stack (native.sh): /rest/v1 goes to PostgREST and /auth/v1 to
// GoTrue. Loopback only. Nothing else the Supabase gateway serves (storage, realtime) exists here.
import http from "node:http";

const routes = { "/rest/v1": Number(process.env.REST_PORT), "/auth/v1": Number(process.env.AUTH_PORT) };
http
  .createServer((req, res) => {
    const prefix = Object.keys(routes).find((p) => req.url.startsWith(p));
    if (!prefix) return void res.writeHead(404, { "content-type": "application/json" }).end("{}");
    const headers = { ...req.headers, host: "127.0.0.1" };
    // supabase-js always sends the key as `apikey`; PostgREST and GoTrue read the Authorization header.
    if (!headers.authorization && headers.apikey) headers.authorization = `Bearer ${headers.apikey}`;
    const upstream = http.request(
      { host: "127.0.0.1", port: routes[prefix], method: req.method, path: req.url.slice(prefix.length) || "/", headers },
      (reply) => {
        res.writeHead(reply.statusCode, reply.headers);
        reply.pipe(res);
      },
    );
    upstream.on("error", () => res.writeHead(502, { "content-type": "application/json" }).end("{}"));
    req.pipe(upstream);
  })
  .listen(Number(process.env.PORT), "127.0.0.1");
