// Sobe a API real (dist/) sobre um banco descartável em memória (PGlite com todas as migrations) e um
// Supabase falso (JWKS, Auth e Storage em memória). Nada sai da máquina e o banco do .env nunca é tocado.
//
// O banco roda como `ibg_api` (RLS ativa), como em produção. `asOwner()` troca para o dono só para
// preparar massa e conferir resultados; as requisições são feitas uma de cada vez.
const http = require("node:http");
const crypto = require("node:crypto");
const { fullDb } = require("./full-db.cjs");

// ------------------------------------------------------------------ Supabase falso
async function startFakeSupabase() {
  /** onUserCreated(user): gancho chamado quando o Auth cria uma conta (o harness grava em auth.users) */
  const fake = { onUserCreated: null };
  const jose = await import("jose");
  const { publicKey, privateKey } = await jose.generateKeyPair("ES256");
  const jwk = { ...(await jose.exportJWK(publicKey)), kid: "test-key", alg: "ES256", use: "sig" };
  const objects = new Map(); // "bucket/path" -> { body: Buffer, contentType }
  const users = new Map(); // id -> { id, email, password, displayName }
  const requests = [];

  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    const body = await readBody(request);
    requests.push(`${request.method} ${url.pathname}`);
    const send = (status, payload, headers = {}) => {
      const isBuffer = Buffer.isBuffer(payload);
      response.writeHead(status, {
        "content-type": isBuffer ? headers["content-type"] ?? "application/octet-stream" : "application/json",
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "*",
        "access-control-allow-methods": "*",
        ...headers,
      });
      response.end(isBuffer ? payload : JSON.stringify(payload));
    };
    if (request.method === "OPTIONS") return send(204, {});
    try {
      return await route(request.method, url, body, send);
    } catch (error) {
      return send(500, { message: String(error?.message ?? error) });
    }
  });

  async function route(method, url, body, send) {
    const path = decodeURIComponent(url.pathname);
    if (path === "/auth/v1/.well-known/jwks.json") return send(200, { keys: [jwk] });

    // ---- Auth (o front usa supabase-js; a API usa o admin para criar usuários de convite)
    if (path === "/auth/v1/token" && method === "POST") {
      const input = json(body);
      const grant = url.searchParams.get("grant_type");
      let user;
      if (grant === "password") {
        user = [...users.values()].find((item) => item.email === String(input.email).toLowerCase());
        if (!user || user.password !== input.password) {
          return send(400, { error: "invalid_grant", error_description: "Invalid login credentials", code: "invalid_credentials" });
        }
      } else if (grant === "refresh_token") {
        user = users.get(String(input.refresh_token).split(":")[1]);
        if (!user) return send(400, { error: "invalid_grant", error_description: "Invalid Refresh Token" });
      } else {
        return send(400, { error: "unsupported_grant_type" });
      }
      return send(200, await session(user));
    }
    if (path === "/auth/v1/user" && method === "GET") {
      const user = await userFromBearer();
      return user ? send(200, publicUser(user)) : send(401, { message: "invalid JWT" });
    }
    if (path === "/auth/v1/user" && method === "PUT") {
      const user = await userFromBearer();
      if (!user) return send(401, { message: "invalid JWT" });
      const input = json(body);
      if (input.password) user.password = input.password;
      if (input.data?.display_name) user.displayName = input.data.display_name;
      return send(200, publicUser(user));
    }
    if (path === "/auth/v1/logout") return send(204, {});
    if (path === "/auth/v1/factors" && method === "GET") return send(200, []);
    // ---- MFA (TOTP): cadastrar, desafiar e verificar. O código aceito é sempre FAKE_TOTP_CODE.
    if (path === "/auth/v1/factors" && method === "POST") {
      const user = await userFromBearer();
      if (!user) return send(401, { message: "invalid JWT" });
      const input = json(body);
      user.factor = { id: `factor-${crypto.randomUUID()}`, status: "unverified", friendlyName: input.friendly_name ?? "app" };
      return send(200, {
        id: user.factor.id, type: "totp", friendly_name: user.factor.friendlyName,
        totp: { qr_code: FAKE_TOTP_QR, secret: FAKE_TOTP_SECRET, uri: `otpauth://totp/Eklesis:${user.email}?secret=${FAKE_TOTP_SECRET}` },
      });
    }
    let factorRoute;
    if ((factorRoute = /^\/auth\/v1\/factors\/([^/]+)\/(challenge|verify)$/.exec(path)) && method === "POST") {
      const user = await userFromBearer();
      if (!user || user.factor?.id !== factorRoute[1]) return send(404, { code: "mfa_factor_not_found", message: "Factor not found" });
      if (factorRoute[2] === "challenge") {
        return send(200, { id: crypto.randomUUID(), type: "totp", expires_at: Math.floor(Date.now() / 1000) + 300 });
      }
      if (json(body).code !== FAKE_TOTP_CODE) {
        return send(422, { code: "mfa_verification_failed", error_code: "mfa_verification_failed", msg: "Invalid TOTP code entered", message: "Invalid TOTP code entered" });
      }
      user.factor.status = "verified";
      user.aal = "aal2";
      return send(200, await session(user));
    }
    if (path === "/auth/v1/admin/users" && method === "POST") {
      const input = json(body);
      const user = addUser({ email: input.email, password: input.password ?? crypto.randomUUID(), displayName: input.user_metadata?.display_name });
      // Como no Supabase, a conta criada pelo Auth passa a existir em auth.users
      if (fake.onUserCreated) await fake.onUserCreated(user);
      return send(200, publicUser(user));
    }
    if (path.startsWith("/auth/v1/admin/users/") && method === "GET") {
      const user = users.get(path.split("/").pop());
      return user ? send(200, publicUser(user)) : send(404, { message: "User not found" });
    }
    if (path.startsWith("/auth/v1/admin/users/") && method === "DELETE") {
      users.delete(path.split("/").pop());
      return send(200, {});
    }

    // ---- Storage (buckets privados; o front envia pela URL assinada)
    const storage = /^\/storage\/v1\/(.+)$/.exec(path)?.[1];
    if (storage) {
      let match;
      if ((match = /^bucket\/([^/]+)$/.exec(storage))) {
        return send(200, { id: match[1], name: match[1], public: false, file_size_limit: 10 * 1024 * 1024, allowed_mime_types: null });
      }
      if ((match = /^object\/upload\/sign\/(.+)$/.exec(storage))) {
        if (method === "POST") {
          const token = crypto.randomUUID();
          return send(200, { url: `/object/upload/sign/${match[1]}?token=${token}`, token });
        }
        objects.set(match[1], { body: uploadedBytes(body), contentType: uploadedType(body, currentContentType) });
        return send(200, { Key: match[1] });
      }
      if ((match = /^object\/sign\/(.+)$/.exec(storage))) {
        // GET na URL assinada baixa o arquivo; POST gera a URL
        if (method === "GET") {
          const object = objects.get(match[1]);
          return object
            ? send(200, object.body, { "content-type": object.contentType })
            : send(400, { statusCode: "404", error: "not_found", message: "Object not found" });
        }
        return send(200, { signedURL: `/object/sign/${match[1]}?token=${crypto.randomUUID()}` });
      }
      if ((match = /^object\/info\/(?:authenticated\/)?(.+)$/.exec(storage))) {
        const object = objects.get(match[1]);
        return object ? send(200, { name: match[1], size: object.body.length, content_type: object.contentType, metadata: { size: object.body.length, mimetype: object.contentType } }) : send(404, { error: "not_found", message: "Object not found", statusCode: "404" });
      }
      if ((match = /^object\/(?:authenticated\/)?(.+)$/.exec(storage))) {
        const key = match[1];
        if (method === "DELETE") {
          const prefixes = json(body).prefixes ?? [];
          const bucket = key.replace(/\/$/, "");
          for (const prefix of prefixes) objects.delete(`${bucket}/${prefix}`);
          return send(200, prefixes.map((name) => ({ name })));
        }
        if (method === "POST" || method === "PUT") {
          objects.set(key, { body: uploadedBytes(body), contentType: uploadedType(body, currentContentType) });
          return send(200, { Key: key });
        }
        const object = objects.get(key);
        return object ? send(200, object.body, { "content-type": object.contentType }) : send(400, { statusCode: "404", error: "not_found", message: "Object not found" });
      }
    }
    return send(404, { message: `fake supabase: rota não simulada ${method} ${path}` });

    async function userFromBearer() {
      const token = /^Bearer (.+)$/.exec(currentAuthorization ?? "")?.[1];
      if (!token) return null;
      try {
        const { payload } = await jose.jwtVerify(token, publicKey);
        return users.get(payload.sub) ?? null;
      } catch {
        return null;
      }
    }
  }

  let currentAuthorization = null;
  let currentContentType = null;
  server.prependListener("request", (request) => {
    currentAuthorization = request.headers.authorization ?? null;
    currentContentType = request.headers["content-type"] ?? null;
  });
  await new Promise((resolve) => server.listen(Number(process.env.FAKE_SUPABASE_PORT ?? 0), "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;

  async function sign(userId, { aal = "aal2", email } = {}) {
    return new jose.SignJWT({ aal, role: "authenticated", ...(email ? { email } : {}), amr: [{ method: aal === "aal2" ? "totp" : "password", timestamp: Math.floor(Date.now() / 1000) }] })
      .setProtectedHeader({ alg: "ES256", kid: "test-key" })
      .setSubject(userId)
      .setIssuer(`${url}/auth/v1`)
      .setAudience("authenticated")
      .setIssuedAt()
      .setExpirationTime("2h")
      .sign(privateKey);
  }

  async function session(user) {
    const accessToken = await sign(user.id, { aal: user.aal ?? "aal2", email: user.email });
    return {
      access_token: accessToken,
      token_type: "bearer",
      expires_in: 7200,
      expires_at: Math.floor(Date.now() / 1000) + 7200,
      refresh_token: `refresh:${user.id}`,
      user: publicUser(user),
    };
  }

  /** aal "aal1": conta ainda sem autenticador (vai para a tela de configurar o MFA) */
  function addUser({ id = crypto.randomUUID(), email, password = "Senha123", displayName = null, aal = "aal2" }) {
    const factor = aal === "aal2" ? { id: `factor-${id}`, status: "verified", friendlyName: "app" } : null;
    const user = { id, email: String(email).toLowerCase(), password, displayName, aal, factor };
    users.set(id, user);
    return user;
  }

  function publicUser(user) {
    return {
      id: user.id,
      aud: "authenticated",
      role: "authenticated",
      email: user.email,
      email_confirmed_at: "2026-01-01T00:00:00Z",
      user_metadata: { display_name: user.displayName },
      app_metadata: { provider: "email" },
      factors: user.factor ? [{ id: user.factor.id, factor_type: "totp", status: user.factor.status, friendly_name: user.factor.friendlyName,
        created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" }] : [],
      created_at: "2026-01-01T00:00:00Z",
    };
  }

  return Object.assign(fake, {
    url,
    sign,
    addUser,
    objects,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  });
}

function readBody(request) {
  return new Promise((resolve) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

/** Tipo do arquivo enviado: o da parte do multipart ou o cabeçalho da requisição */
function uploadedType(body, header) {
  const part = /\r\nContent-Type: ([^\r\n]+)\r\n/i.exec(body.toString("latin1").slice(0, 1000))?.[1];
  if (part) return part.trim();
  return header && !header.startsWith("multipart/") ? header : "application/octet-stream";
}

function json(buffer) {
  try {
    return JSON.parse(buffer.toString("utf8") || "{}");
  } catch {
    return {};
  }
}

/** supabase-js envia o arquivo como corpo cru ou como multipart; aqui basta o conteúdo */
function uploadedBytes(body) {
  const text = body.toString("latin1");
  const boundary = /^--([^\r\n]+)\r\n/.exec(text)?.[1];
  if (!boundary) return body;
  const start = text.indexOf("\r\n\r\n") + 4;
  const end = text.indexOf(`\r\n--${boundary}`, start);
  return body.subarray(start, end > start ? end : undefined);
}

// ------------------------------------------------------------------ pg.Pool sobre o PGlite
const PG_LIKE_PARSERS = {
  20: (value) => value, // int8 como texto, igual ao driver pg
  1082: (value) => { // date como meia-noite local, igual ao driver pg
    const [year, month, day] = value.split("-").map(Number);
    return new Date(year, month - 1, day);
  },
};

function commandOf(text) {
  const cleaned = text.replace(/--[^\n]*\n/g, " ").trim().toLowerCase();
  const first = /^(\w+)/.exec(cleaned)?.[1] ?? "";
  if (first !== "with") return first.toUpperCase();
  const tail = /\)\s*(insert|update|delete|select|merge)\b[^()]*$/.exec(cleaned);
  return (tail?.[1] ?? "select").toUpperCase();
}

// Uma única conexão PGlite para todos os pools: as conexões entram em fila, e cada uma assume o role do
// usuário da sua URL (ibg_api, ibg_platform ou o dono), voltando a ibg_api ao ser liberada.
const sharedQueues = new WeakMap();

class PglitePool {
  constructor(db, config = {}) {
    this.db = db;
    const user = config.connectionString ? decodeURIComponent(new URL(config.connectionString).username) : "ibg_api";
    this.role = user === "owner" ? null : user;
  }

  async connect() {
    let release;
    const previous = sharedQueues.get(this.db) ?? Promise.resolve();
    sharedQueues.set(this.db, new Promise((resolve) => { release = resolve; }));
    await previous;
    await this.db.exec(this.role ? `set role ${this.role}` : "reset role");
    let released = false;
    return {
      query: (text, params) => runQuery(this.db, text, params),
      release: () => {
        if (!released) {
          released = true;
          this.db.exec("set role ibg_api").finally(release);
        }
      },
    };
  }

  async query(text, params) {
    const client = await this.connect();
    try {
      return await client.query(text, params);
    } finally {
      client.release();
    }
  }

  on() {
    return this;
  }

  async end() {}
}

async function runQuery(db, text, params) {
  const config = typeof text === "object" ? text : { text, values: params };
  const result = await db.query(config.text, config.values ?? [], { parsers: PG_LIKE_PARSERS });
  const command = commandOf(config.text);
  return {
    command,
    rowCount: ["INSERT", "UPDATE", "DELETE", "MERGE"].includes(command) ? result.affectedRows ?? 0 : result.rows.length,
    rows: result.rows,
    fields: result.fields,
  };
}

// ------------------------------------------------------------------ API
async function startApi({ db, supabase, keepThrottle = false }) {
  Object.assign(process.env, {
    NODE_ENV: "test",
    PORT: "3999",
    SUPABASE_DB_URL: "postgresql://ibg_api@pglite/test",
    SUPABASE_DB_OWNER_URL: "postgresql://owner@pglite/test",
    SUPABASE_PLATFORM_DB_URL: "postgresql://ibg_platform@pglite/test",
    SUPABASE_URL: supabase.url,
    SUPABASE_JWKS_URL: `${supabase.url}/auth/v1/.well-known/jwks.json`,
    SUPABASE_SERVICE_KEY: "service-key",
    APP_BASE_DOMAIN: "example.test",
    CORS_ORIGINS: process.env.E2E_FRONT_ORIGIN ?? "http://localhost:4200",
    WORKER: "false",
  });
  const pg = require("pg");
  pg.Pool = class extends PglitePool {
    constructor(config) {
      super(db, config);
    }
  };

  require("reflect-metadata");
  const { NestFactory } = require("@nestjs/core");
  const { ZodValidationPipe } = require("nestjs-zod");
  const { AppModule } = require("../../dist/app.module");
  const { TenantContext } = require("../../dist/common/tenant/tenant-context");

  // O limitador global (100 requisições/min por IP) é desligado: as suítes fazem centenas de chamadas seguidas
  if (!keepThrottle) {
    const { ThrottlerGuard } = require("@nestjs/throttler");
    ThrottlerGuard.prototype.canActivate = async () => true;
  }

  const app = await NestFactory.create(AppModule, { logger: process.env.HARNESS_LOGS ? undefined : false });
  const tenantContext = app.get(TenantContext);
  app.use((request, response, next) => {
    const requestId = crypto.randomUUID();
    response.setHeader("X-Request-Id", requestId);
    request.requestId = requestId;
    tenantContext.run(requestId, next);
  });
  app.enableCors({ origin: process.env.CORS_ORIGINS.split(",") });
  app.useGlobalPipes(new ZodValidationPipe());
  await app.listen(Number(process.env.API_PORT ?? 0), "127.0.0.1");
  const address = app.getHttpServer().address();
  return { app, url: `http://127.0.0.1:${address.port}` };
}

/** Todas as rotas HTTP da API, lidas dos controllers registrados (rota nova entra sozinha nas suítes) */
function listRoutes(app) {
  const { ModulesContainer, Reflector } = require("@nestjs/core");
  const reflector = new Reflector();
  const methods = ["GET", "POST", "PUT", "DELETE", "PATCH", "ALL", "OPTIONS", "HEAD"];
  const routes = [];
  for (const module of app.get(ModulesContainer).values()) {
    for (const wrapper of module.controllers.values()) {
      const controller = wrapper.metatype;
      if (!controller?.prototype) continue;
      const base = String(Reflect.getMetadata("path", controller) ?? "").replace(/^\/|\/$/g, "");
      for (const name of Object.getOwnPropertyNames(controller.prototype)) {
        const handler = controller.prototype[name];
        if (name === "constructor" || typeof handler !== "function") continue;
        const methodIndex = Reflect.getMetadata("method", handler);
        const path = Reflect.getMetadata("path", handler);
        if (methodIndex === undefined || path === undefined) continue;
        const flag = (key) => !!reflector.getAllAndOverride(key, [handler, controller]);
        routes.push({
          method: methods[methodIndex],
          path: `/${[base, String(path).replace(/^\/|\/$/g, "")].filter(Boolean).join("/")}`,
          controller: controller.name,
          handler: name,
          permissions: reflector.getAllAndOverride("requiredPermissions", [handler, controller]) ?? [],
          isPublic: flag("isPublic"),
          tenantOptional: flag("tenantOptional"),
          idempotent: flag("requireIdempotency"),
        });
      }
    }
  }
  return routes;
}

// ------------------------------------------------------------------ cenário base: duas igrejas
const ROLES = ["TENANT_ADMIN", "TREASURER", "SECRETARY", "FISCAL", "PRESIDENT", "EBD_SUPERINTENDENT", "EBD_TEACHER", "RELIGIOUS_EDUCATION"];

const FAKE_TOTP_CODE = "123456";
const FAKE_TOTP_SECRET = "JBSWY3DPEHPK3PXP";
const FAKE_TOTP_QR = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="white"/><rect x="2" y="2" width="6" height="6"/></svg>';

async function startHarness(options = {}) {
  const db = await fullDb();
  const supabase = await startFakeSupabase();
  const tenants = {};
  for (const key of ["A", "B"]) {
    const id = crypto.randomUUID();
    await db.query(
      `insert into tenants (id, slug, name, status, timezone) values ($1, $2, $3, 'ACTIVE', 'America/Sao_Paulo')`,
      [id, `igreja-${key.toLowerCase()}`, `Igreja ${key}`],
    );
    await db.query(`select v2_seed_tenant_defaults($1)`, [id]);
    tenants[key] = { id, key, users: {} };
    for (const role of ROLES) {
      const email = `${role.toLowerCase()}.${key.toLowerCase()}@example.test`;
      const user = supabase.addUser({ email, displayName: `${role} ${key}` });
      await db.query(`insert into auth.users (id, email) values ($1, $2)`, [user.id, email]);
      await db.query(`insert into user_profiles (user_id, display_name) values ($1, $2) on conflict do nothing`, [user.id, user.displayName]);
      const membership = await db.query(
        `insert into tenant_memberships (tenant_id, user_id, status) values ($1, $2, 'ACTIVE') returning id`,
        [id, user.id],
      );
      await db.query(`insert into membership_roles (tenant_id, membership_id, role) values ($1, $2, $3)`, [id, membership.rows[0].id, role]);
      tenants[key].users[role] = { id: user.id, email, membershipId: membership.rows[0].id };
    }
  }

  await db.exec(`set role ibg_api`);
  const api = await startApi({ db, supabase, ...options });
  supabase.onUserCreated = (user) => asOwner((owner) =>
    owner.query(`insert into auth.users (id, email) values ($1, $2) on conflict do nothing`, [user.id, user.email]));

  // Como dono do banco, na mesma fila das conexões da API (não troca o role no meio de uma requisição)
  async function asOwner(operation) {
    const client = await new PglitePool(db, { connectionString: "postgresql://owner@pglite/test" }).connect();
    try {
      return await operation(db);
    } finally {
      client.release();
    }
  }

  async function request(method, path, { as, tenant, body, headers = {}, aal = "aal2", raw = false } = {}) {
    const requestHeaders = { ...headers };
    if (as) requestHeaders.authorization = `Bearer ${await supabase.sign(as.id, { aal, email: as.email })}`;
    if (tenant) requestHeaders["x-tenant-id"] = tenant.id ?? tenant;
    let payload;
    if (body !== undefined) {
      requestHeaders["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const response = await fetch(`${api.url}${path}`, { method, headers: requestHeaders, body: payload });
    const text = raw ? null : await response.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    return { status: response.status, data, headers: response.headers, response };
  }

  async function close() {
    await api.app.close();
    await supabase.close();
    await db.close();
  }

  return { db, supabase, api, tenants, asOwner, request, close, ROLES, routes: () => listRoutes(api.app) };
}

module.exports = { startHarness, startFakeSupabase, startApi, listRoutes, PglitePool };
