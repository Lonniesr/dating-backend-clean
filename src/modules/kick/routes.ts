import { Router, Request, Response } from "express";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "crypto";
import prisma from "../../prisma";
import { env } from "../../config/env";
import { requireUser } from "../../middleware/requireUser";
import { createVerify } from "crypto";

const router = Router();

interface KickConnectionState {
  userId: string;
  state: string;
  verifier: string;
  expiresAt: number;
  browserHash: string;
  returnUrl: string;
  cookieHash?: string;
  code?: string;
}

interface KickTokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

interface KickUserResponse {
  data: {
    user_id: number;
  }[];
}

interface KickChannelResponse {
  data: {
    broadcaster_user_id: number;
    slug: string;
  }[];
}

const cookieOptions = {
  httpOnly: true,
  secure: env.NODE_ENV === "production",
  sameSite: "lax" as const,
  path: "/api/kick/callback",
};

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const validSecret = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);

async function consume(key: string) {
  try {
    return await prisma.kickOAuthState.delete({ where: { stateHash: hash(key) } });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "P2025") return null;
    throw error;
  }
}

async function store(key: string, data: KickConnectionState) {
  await prisma.kickOAuthState.create({ data: {
    stateHash: hash(key), encryptedData: encrypt(JSON.stringify(data)),
    expiresAt: new Date(data.expiresAt),
  } });
}

function encryptionKey(): Buffer {
  const key = process.env.KICK_TOKEN_ENCRYPTION_KEY;

  if (!key || !/^[a-fA-F0-9]{64}$/.test(key)) {
    throw new Error("Kick encryption key is not configured.");
  }

  return Buffer.from(key, "hex");
}

function encrypt(value: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);

  const encrypted = Buffer.concat([
    cipher.update(value, "utf8"),
    cipher.final(),
  ]);

  return [
    iv.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
    encrypted.toString("base64url"),
  ].join(".");
}

function decrypt(value: string): string {
  const [iv, tag, encrypted] = value.split(".");

  if (!iv || !tag || !encrypted) {
    throw new Error("Invalid Kick connection data.");
  }

  const decipher = createDecipheriv(
    "aes-256-gcm",
    encryptionKey(),
    Buffer.from(iv, "base64url")
  );

  decipher.setAuthTag(Buffer.from(tag, "base64url"));

  return Buffer.concat([
    decipher.update(Buffer.from(encrypted, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

function kickConfig() {
  const clientId = env.KICK_CLIENT_ID;
  const clientSecret = env.KICK_CLIENT_SECRET;
  const redirectUri = env.KICK_REDIRECT_URI;

  if (!clientId || !clientSecret || !redirectUri) {
    throw new Error("Kick integration is not configured.");
  }

  encryptionKey();

  return { clientId, clientSecret, redirectUri };
}

/* =========================
   REFRESH KICK ACCESS TOKEN
========================= */

async function refreshKickAccessToken(
  userId: string
): Promise<string> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      kickAccessToken: true,
      kickRefreshToken: true,
      kickTokenExpiresAt: true,
    },
  });

  if (!user?.kickAccessToken || !user.kickRefreshToken) {
    throw new Error("Kick account is not connected.");
  }

  // Reuse the existing token if it is still valid.
  if (
    user.kickTokenExpiresAt &&
    user.kickTokenExpiresAt.getTime() > Date.now() + 60000
  ) {
    return decrypt(user.kickAccessToken);
  }

  const { clientId, clientSecret } = kickConfig();

  const response = await fetch(
    "https://id.kick.com/oauth/token",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: decrypt(user.kickRefreshToken),
      }),
      signal: AbortSignal.timeout(15000),
    }
  );

  if (!response.ok) {
    console.warn("[Kick refresh] Token refresh failed", {
      status: response.status,
    });

    throw new Error("Unable to refresh Kick credentials.");
  }

  const tokens = await response.json() as KickTokenResponse;

  if (
    !tokens.access_token ||
    !Number.isFinite(tokens.expires_in) ||
    tokens.expires_in <= 0
  ) {
    throw new Error("Kick returned invalid credentials.");
  }

  await prisma.user.update({
    where: { id: userId },
    data: {
      kickAccessToken: encrypt(tokens.access_token),
      kickRefreshToken: tokens.refresh_token
        ? encrypt(tokens.refresh_token)
        : user.kickRefreshToken,
      kickTokenExpiresAt: new Date(
        Date.now() + tokens.expires_in * 1000
      ),
    },
  });

  console.info("[Kick refresh] Credentials refreshed");

  return tokens.access_token;
}

/* =========================
   REVOKE KICK TOKEN
========================= */

async function revokeKickToken(
  token: string,
  tokenType: "access_token" | "refresh_token"
): Promise<void> {
  const { clientId, clientSecret } = kickConfig();

  const credentials = Buffer.from(
    `${clientId}:${clientSecret}`
  ).toString("base64");

  const response = await fetch(
    "https://id.kick.com/oauth/revoke",
    {
      method: "POST",
      headers: {
        Authorization: `Basic ${credentials}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        token,
        token_type_hint: tokenType,
      }),
      signal: AbortSignal.timeout(15000),
    }
  );

  if (!response.ok) {
    console.warn("[Kick revoke] Token revocation failed", {
      status: response.status,
      tokenType,
    });

    throw new Error("Unable to revoke Kick credentials.");
  }

  console.info("[Kick revoke] Token revoked", {
    tokenType,
  });
}

/* =========================
   REMOVE KICK SUBSCRIPTIONS
========================= */

async function removeKickSubscriptions(
  accessToken: string,
  kickUserId: string
): Promise<void> {
  const url = new URL(
    "https://api.kick.com/public/v1/events/subscriptions"
  );

  url.searchParams.set(
    "broadcaster_user_id",
    kickUserId
  );

  const headers = {
    Authorization: `Bearer ${accessToken}`,
  };

  const response = await fetch(url.toString(), {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(15000),
  });

  if (!response.ok) {
    console.warn("[Kick disconnect] Subscription lookup failed", {
      status: response.status,
    });

    throw new Error("Unable to retrieve Kick subscriptions.");
  }

  const result = await response.json() as {
    data?: {
      id: string;
      broadcaster_user_id: number;
      event: string;
    }[];
  };

  if (!Array.isArray(result.data)) {
    throw new Error("Invalid Kick subscription response.");
  }

  const subscriptions = result.data.filter(
    (item) =>
      String(item.broadcaster_user_id) === kickUserId &&
      item.event === "livestream.status.updated" &&
      typeof item.id === "string" &&
      item.id.length > 0
  );

  if (subscriptions.length === 0) {
    console.info("[Kick disconnect] No live subscriptions found");
    return;
  }

  for (const subscription of subscriptions) {
    const deleteUrl = new URL(
      "https://api.kick.com/public/v1/events/subscriptions"
    );

    deleteUrl.searchParams.set("id", subscription.id);

    const deleteResponse = await fetch(
      deleteUrl.toString(),
      {
        method: "DELETE",
        headers,
        signal: AbortSignal.timeout(15000),
      }
    );

    if (!deleteResponse.ok) {
      console.warn("[Kick disconnect] Subscription removal failed", {
        status: deleteResponse.status,
      });

      throw new Error("Unable to remove Kick subscription.");
    }
  }

  console.info("[Kick disconnect] Live subscriptions removed");
}

async function canConnect(userId: string): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      verified: true,
      banned: true,
      shadowBanned: true,
    },
  });

  return Boolean(user?.verified && !user.banned && !user.shadowBanned);
}

/* =========================
   KICK ACCOUNT STATUS
========================= */

router.get("/status", requireUser, async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;

    if (!userId) {
      return res.sendStatus(401);
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        verified: true,
        banned: true,
        shadowBanned: true,
        kickUserId: true,
        kickChannelSlug: true,
        kickIsLive: true,
        kickStreamTitle: true,
        kickStreamStartedAt: true,
      },
    });

    if (!user) {
      return res.sendStatus(404);
    }

    const connected = Boolean(
      user.kickUserId && user.kickChannelSlug
    );

    const eligible =
      user.verified &&
      !user.banned &&
      !user.shadowBanned;

    res.set("Cache-Control", "no-store");

    return res.json({
      connected,
      eligible,
      channelSlug: connected
        ? user.kickChannelSlug
        : null,
      isLive: connected && eligible && user.kickIsLive,
      streamTitle:
        connected && eligible && user.kickIsLive
          ? user.kickStreamTitle
          : null,
      streamStartedAt:
        connected && eligible && user.kickIsLive
          ? user.kickStreamStartedAt
          : null,
    });
  } catch {
    console.error("[Kick status] Unable to retrieve status");

    return res.status(500).json({
      error: "Unable to retrieve Kick account status.",
    });
  }
});

/* =========================
   DISCONNECT KICK ACCOUNT
========================= */

router.post("/disconnect", requireUser, async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;

    if (!userId) {
      return res.sendStatus(401);
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        kickUserId: true,
        kickAccessToken: true,
        kickRefreshToken: true,
      },
    });

    if (!user) {
      return res.sendStatus(404);
    }

    let cleanupIncomplete = false;

    if (user.kickUserId) {
      try {
        const accessToken = await refreshKickAccessToken(userId);

        await removeKickSubscriptions(
          accessToken,
          user.kickUserId
        );
      } catch {
        cleanupIncomplete = true;

        console.warn(
          "[Kick disconnect] Unable to remove remote subscriptions"
        );
      }
    }

    // Retrieve the latest credentials after any token refresh.
    const credentials = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        kickUserId: true,
        kickAccessToken: true,
        kickRefreshToken: true,
      },
    });

    if (!credentials) {
      return res.sendStatus(404);
    }

    if (credentials.kickUserId !== user.kickUserId) {
      return res.status(409).json({
        error: "Kick connection changed. Please try again.",
      });
    }

    // Attempt refresh token revocation independently.
    if (credentials.kickRefreshToken) {
      try {
        await revokeKickToken(
          decrypt(credentials.kickRefreshToken),
          "refresh_token"
        );
      } catch {
        cleanupIncomplete = true;

        console.warn(
          "[Kick disconnect] Refresh token revocation failed"
        );
      }
    }

    // Attempt access token revocation independently.
    if (credentials.kickAccessToken) {
      try {
        await revokeKickToken(
          decrypt(credentials.kickAccessToken),
          "access_token"
        );
      } catch {
        cleanupIncomplete = true;

        console.warn(
          "[Kick disconnect] Access token revocation failed"
        );
      }
    }

    // Clear the local connection even if Kick cleanup fails.
    const result = await prisma.user.updateMany({
      where: {
        id: userId,
        kickUserId: credentials.kickUserId,
        kickAccessToken: credentials.kickAccessToken,
        kickRefreshToken: credentials.kickRefreshToken,
      },
      data: {
        kickUserId: null,
        kickChannelSlug: null,
        kickAccessToken: null,
        kickRefreshToken: null,
        kickTokenExpiresAt: null,
        kickSubscriptionId: null,
        kickIsLive: false,
        kickStreamTitle: null,
        kickStreamStartedAt: null,
      },
    });

    if (result.count === 0) {
      return res.status(409).json({
        error: "Kick connection changed. Please try again.",
      });
    }

    console.info("[Kick disconnect] Account disconnected", {
      cleanupIncomplete,
    });

    return res.json({
      connected: false,
      cleanupIncomplete,
      message: cleanupIncomplete
        ? "Disconnected from LynQ. Please review LynQ's authorization in your Kick account settings."
        : "Kick account disconnected successfully.",
    });

  } catch {
    console.error("[Kick disconnect] Unable to disconnect account");

    return res.status(500).json({
      error: "Unable to disconnect Kick. Please try again.",
    });
  }
});

/* Connect a verified LynQ member to Kick */
router.post("/connect", requireUser, async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;

    if (!userId || !(await canConnect(userId))) {
      return res.status(403).json({
        error: "A verified LynQ account is required.",
      });
    }

    const { redirectUri } = kickConfig();
    const { browserSecret, returnUrl } = req.body ?? {};
    if (!validSecret(browserSecret) || typeof returnUrl !== "string" || !env.FRONTEND_URL) {
      return res.status(400).json({ error: "Invalid connection request." });
    }
    const destination = new URL(returnUrl);
    if (destination.origin !== new URL(env.FRONTEND_URL).origin) {
      return res.status(400).json({ error: "Invalid return URL." });
    }
    destination.search = "";
    destination.hash = "";
    const ticket = randomBytes(32).toString("base64url");
    const connection: KickConnectionState = {
      userId, state: randomBytes(32).toString("base64url"),
      verifier: randomBytes(32).toString("base64url"),
      expiresAt: Date.now() + 10 * 60 * 1000,
      browserHash: hash(browserSecret), returnUrl: destination.toString(),
    };
    await prisma.kickOAuthState.deleteMany({ where: { expiresAt: { lte: new Date() } } });
    await store("start:" + ticket, connection);
    const start = new URL("/api/kick/start", redirectUri);
    start.searchParams.set("ticket", ticket);
    res.set("Cache-Control", "no-store");
    return res.json({ authorizationUrl: start.toString() });
  } catch {
    return res.status(500).json({ error: "Unable to start the Kick connection." });
  }
});

router.get("/start", async (req: Request, res: Response) => {
  try {
    res.set("Cache-Control", "no-store");
    res.set("Referrer-Policy", "no-referrer");
    const ticket = req.query.ticket;
    if (!validSecret(ticket)) return res.sendStatus(400);
    const record = await consume("start:" + ticket);
    if (!record || record.expiresAt.getTime() <= Date.now()) return res.sendStatus(400);
    const connection = JSON.parse(decrypt(record.encryptedData)) as KickConnectionState;
    if (!(await canConnect(connection.userId))) return res.sendStatus(403);
    const browserCookie = randomBytes(32).toString("base64url");
    connection.cookieHash = hash(browserCookie);
    await store("callback:" + connection.state, connection);
    const { clientId, redirectUri } = kickConfig();
    const authorizationUrl = new URL("https://id.kick.com/oauth/authorize");
    authorizationUrl.search = new URLSearchParams({
      response_type: "code", client_id: clientId, redirect_uri: redirectUri,
      scope: "user:read channel:read events:subscribe", state: connection.state,
      code_challenge: createHash("sha256").update(connection.verifier).digest("base64url"),
      code_challenge_method: "S256",
    }).toString();
    res.cookie("lynq_kick_oauth", browserCookie, { ...cookieOptions, maxAge: 10 * 60 * 1000 });
    return res.redirect(303, authorizationUrl.toString());
  } catch {
    return res.status(500).json({ error: "Unable to start Kick authorization." });
  }
});

router.get("/callback", async (req: Request, res: Response) => {
  try {
    res.set("Cache-Control", "no-store");
    res.set("Referrer-Policy", "no-referrer");
    const { code, state } = req.query;
    const cookie = req.cookies?.lynq_kick_oauth;
    if (typeof code !== "string" || !code || !validSecret(state) || !validSecret(cookie)) {
      return res.status(400).json({ error: "Kick connection was canceled or expired." });
    }
    const key = "callback:" + state;
    const pending = await prisma.kickOAuthState.findUnique({ where: { stateHash: hash(key) } });
    if (!pending || pending.expiresAt.getTime() <= Date.now()) return res.sendStatus(400);
    const connection = JSON.parse(decrypt(pending.encryptedData)) as KickConnectionState;
    if (connection.state !== state || connection.cookieHash !== hash(cookie)) return res.sendStatus(400);
    if (!(await consume(key))) return res.sendStatus(400);
    res.clearCookie("lynq_kick_oauth", cookieOptions);
    connection.code = code;
    await store("finish:" + state, connection);
    const destination = new URL(connection.returnUrl);
    destination.searchParams.set("kickState", state);
    return res.redirect(303, destination.toString());
  } catch {
    return res.status(500).json({ error: "Unable to complete Kick authorization." });
  }
});

router.post("/finish", requireUser, async (req: Request, res: Response) => {
  try {
    const { state, browserSecret } = req.body ?? {};
    if (!validSecret(state) || !validSecret(browserSecret)) return res.sendStatus(400);
    const key = "finish:" + state;
    const pending = await prisma.kickOAuthState.findUnique({ where: { stateHash: hash(key) } });
    if (!pending || pending.expiresAt.getTime() <= Date.now()) return res.sendStatus(400);
    const connection = JSON.parse(decrypt(pending.encryptedData)) as KickConnectionState;
    if (connection.userId !== req.user?.id || connection.browserHash !== hash(browserSecret) || connection.state !== state || !connection.code || !(await canConnect(connection.userId))) {
      return res.sendStatus(403);
    }
    if (!(await consume(key))) return res.sendStatus(400);
    const code = connection.code;

    const { clientId, clientSecret, redirectUri } = kickConfig();

    const tokenResponse = await fetch("https://id.kick.com/oauth/token", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        code,
        code_verifier: connection.verifier,
      }),
      signal: AbortSignal.timeout(15000),
    });

    if (!tokenResponse.ok) {
      console.warn("[Kick finish] Token exchange failed", { status: tokenResponse.status });
      return res.status(502).json({
        error: "Kick could not complete authorization.",
      });
    }

    console.info("[Kick finish] Token exchange succeeded");
    const tokens = await tokenResponse.json() as KickTokenResponse;

    if (
      !tokens.access_token ||
      !tokens.refresh_token ||
      !Number.isFinite(tokens.expires_in) ||
      tokens.expires_in <= 0
    ) {
      console.warn("[Kick finish] Invalid token response fields");
      return res.status(502).json({
        error: "Kick returned invalid credentials.",
      });
    }

    const headers = {
      Authorization: `Bearer ${tokens.access_token}`,
    };

    const [userResponse, channelResponse] = await Promise.all([
      fetch("https://api.kick.com/public/v1/users", {
        headers,
        signal: AbortSignal.timeout(15000),
      }),
      fetch("https://api.kick.com/public/v1/channels", {
        headers,
        signal: AbortSignal.timeout(15000),
      }),
    ]);

    if (!userResponse.ok || !channelResponse.ok) {
      console.warn("[Kick finish] User/channel lookup failed", { userStatus: userResponse.status, channelStatus: channelResponse.status });
      return res.status(502).json({
        error: "Unable to retrieve your Kick channel.",
      });
    }

    console.info("[Kick finish] User/channel lookup succeeded");
    const users = await userResponse.json() as KickUserResponse;
    const channels = await channelResponse.json() as KickChannelResponse;

    const kickUser = users.data?.[0];
    const channel = channels.data?.find(
      (item) => item.broadcaster_user_id === kickUser?.user_id
    );

    if (!kickUser?.user_id || !channel?.slug) {
      return res.status(400).json({
        error: "No Kick channel was found for this account.",
      });
    }

    await prisma.user.update({
      where: { id: connection.userId },
      data: {
        kickUserId: String(kickUser.user_id),
        kickChannelSlug: channel.slug,
        kickAccessToken: encrypt(tokens.access_token),
        kickRefreshToken: encrypt(tokens.refresh_token),
        kickTokenExpiresAt: new Date(
          Date.now() + tokens.expires_in * 1000
        ),
        kickIsLive: false,
        kickStreamTitle: null,
        kickStreamStartedAt: null,
      },
    });

console.info("[Kick finish] Account saved; requesting event subscription");
const subscriptionResponse = await fetch(
  "https://api.kick.com/public/v1/events/subscriptions",
  {
    method: "POST",
    headers: {
      Authorization: `Bearer ${tokens.access_token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      method: "webhook",
      events: [
        {
          name: "livestream.status.updated",
          version: 1,
        },
      ],
    }),
    signal: AbortSignal.timeout(15000),
  }
);

if (!subscriptionResponse.ok) {
  console.warn("[Kick finish] Event subscription failed", { status: subscriptionResponse.status });
  return res.status(502).json({
    error: "Kick live notifications could not be subscribed.",
  });
}

const subscriptionResult = await subscriptionResponse.json() as {
  data?: { subscription_id?: string; error?: string }[];
};

const subscription = subscriptionResult.data?.find(
  (item) => item.subscription_id && !item.error
);

if (!subscription?.subscription_id) {
  console.warn("[Kick finish] No successful event subscription in response");

  return res.status(502).json({
    error: "Kick live notification subscription failed.",
  });
}

await prisma.user.update({
  where: { id: connection.userId },
  data: {
    kickSubscriptionId: subscription.subscription_id,
  },
});

console.info("[Kick finish] Event subscription saved");

    console.info("[Kick finish] Connection completed");
    return res.json({
      message: "Kick account connected successfully.",
    });
  } catch (error) {
    console.error("[Kick finish] Unexpected exception", { name: error instanceof Error ? error.name : "Unknown" });
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "P2002"
    ) {
      return res.status(409).json({
        error: "This Kick account is connected to another LynQ member.",
      });
    }

    return res.status(500).json({
      error: "Unable to complete the Kick connection.",
    });
  }
});

router.post("/webhook", async (req: Request, res: Response) => {
  try {
    const messageId = req.get("Kick-Event-Message-Id");
    const timestamp = req.get("Kick-Event-Message-Timestamp");
    const signature = req.get("Kick-Event-Signature");
    const rawBody = res.locals.kickWebhookRawBody;

    if (
      !messageId ||
      !timestamp ||
      !signature ||
      !Buffer.isBuffer(rawBody)
    ) {
      return res.sendStatus(400);
    }

    const keyResponse = await fetch(
      "https://api.kick.com/public/v1/public-key",
      { signal: AbortSignal.timeout(10000) }
    );

    if (!keyResponse.ok) {
      return res.sendStatus(503);
    }

    const keyData = await keyResponse.json() as {
      public_key?: string;
      data?: { public_key?: string };
    };

    const publicKey =
      keyData.public_key ?? keyData.data?.public_key;

    if (!publicKey) {
      return res.sendStatus(503);
    }

    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${messageId}.${timestamp}.`);
    verifier.update(rawBody);
    verifier.end();

    if (!verifier.verify(publicKey, signature, "base64")) {
      return res.sendStatus(401);
    }

    if (
      req.get("Kick-Event-Type") !== "livestream.status.updated" ||
      req.get("Kick-Event-Version") !== "1"
    ) {
      return res.sendStatus(200);
    }

    const event = JSON.parse(rawBody.toString("utf8"));
    const kickUserId = event.broadcaster?.user_id;
    const isLive = event.is_live;
    const startedAt = new Date(event.started_at);

    if (
      !Number.isSafeInteger(kickUserId) ||
      typeof isLive !== "boolean" ||
      !Number.isFinite(startedAt.getTime())
    ) {
      return res.sendStatus(400);
    }

    await prisma.user.updateMany({
      where: {
        kickUserId: String(kickUserId),
        verified: true,
        OR: [
          { kickStreamStartedAt: null },
          {
            kickStreamStartedAt: isLive
              ? { lt: startedAt }
              : { lte: startedAt },
          },
        ],
      },
      data: {
        kickIsLive: isLive,
        kickStreamTitle:
          isLive && typeof event.title === "string"
            ? event.title
            : null,
        kickStreamStartedAt: startedAt,
      },
    });

    return res.sendStatus(200);
  } catch {
    return res.sendStatus(503);
  }
});

/* =========================
   LIVE NOW MEMBERS
========================= */

router.get("/live-now", requireUser, async (req: Request, res: Response) => {
  try {
    res.set("Cache-Control", "no-store");

    const viewerId = req.user?.id;

    if (!viewerId) {
      return res.sendStatus(401);
    }

    const viewer = await prisma.user.findUnique({
      where: { id: viewerId },
      select: {
        id: true,
        banned: true,
        shadowBanned: true,
        onboardingComplete: true,
      },
    });

    if (
      !viewer ||
      viewer.banned ||
      viewer.shadowBanned ||
      !viewer.onboardingComplete
    ) {
      return res.sendStatus(403);
    }

    /* =========================
       BLOCKED MEMBERS
    ========================= */

    const blocks = await prisma.block.findMany({
      where: {
        OR: [
          { blockerId: viewerId },
          { blockedId: viewerId },
        ],
      },
      select: {
        blockerId: true,
        blockedId: true,
      },
    });

    const blockedIds = blocks.map((block) =>
      block.blockerId === viewerId
        ? block.blockedId
        : block.blockerId
    );

    /* =========================
       ELIGIBLE LIVE MEMBERS
    ========================= */

    const members = await prisma.user.findMany({
      where: {
        id: {
          notIn: [viewerId, ...blockedIds],
        },

        role: {
          in: ["user", "ambassador"],
        },

        verified: true,
        banned: false,
        shadowBanned: false,
        onboardingComplete: true,

        kickIsLive: true,
        kickUserId: { not: null },
        kickChannelSlug: { not: null },

        OR: [
          { ghostMode: false },

          {
            ghostAccessGiven: {
              some: { viewerId },
            },
          },

          {
            conversationsA: {
              some: { userBId: viewerId },
            },
          },

          {
            conversationsB: {
              some: { userAId: viewerId },
            },
          },
        ],
      },

      select: {
        id: true,
        name: true,
        username: true,
        age: true,
        verified: true,

        kickChannelSlug: true,
        kickStreamTitle: true,
        kickStreamStartedAt: true,

        photos: {
          where: {
            isPrivate: false,
          },
          orderBy: {
            order: "asc",
          },
          take: 1,
          select: {
            url: true,
          },
        },
      },

      orderBy: [
        { kickStreamStartedAt: "desc" },
        { id: "asc" },
      ],
    });

    const liveMembers = members
      .filter((member) => Boolean(member.kickChannelSlug))
      .map((member) => ({
        id: member.id,
        name: member.name,
        username: member.username,
        age: member.age,
        verified: member.verified,

        photoUrl: member.photos[0]?.url ?? null,

        kickIsLive: true,
        kickChannelSlug: member.kickChannelSlug,
        kickStreamTitle: member.kickStreamTitle,
        kickStreamStartedAt: member.kickStreamStartedAt,
      }));

    return res.json({
      count: liveMembers.length,
      members: liveMembers,
    });

  } catch (error) {
    console.error("[Kick Live Now] Unable to load live members", error);

    return res.status(500).json({
      error: "Unable to load live members.",
    });
  }
});


export default router;