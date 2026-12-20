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
  sameSite: env.NODE_ENV === "production"
    ? "none" as const
    : "lax" as const,
  path: "/api/kick/callback",
};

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

/* Connect a verified LynQ member to Kick */
router.post("/connect", requireUser, async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;

    if (!userId || !(await canConnect(userId))) {
      return res.status(403).json({
        error: "A verified LynQ account is required.",
      });
    }

    const { clientId, redirectUri } = kickConfig();

    const state = randomBytes(32).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");

    const challenge = createHash("sha256")
      .update(verifier)
      .digest("base64url");

    const connectionState: KickConnectionState = {
      userId,
      state,
      verifier,
      expiresAt: Date.now() + 10 * 60 * 1000,
    };

    res.cookie(
      "lynq_kick_oauth",
      encrypt(JSON.stringify(connectionState)),
      {
        ...cookieOptions,
        maxAge: 10 * 60 * 1000,
      }
    );

    const authorizationUrl = new URL(
      "https://id.kick.com/oauth/authorize"
    );

    authorizationUrl.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: "user:read channel:read events:subscribe",
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
    }).toString();

    return res.json({
      authorizationUrl: authorizationUrl.toString(),
    });
  } catch {
    return res.status(500).json({
      error: "Unable to start the Kick connection.",
    });
  }
});

/* Kick OAuth callback */
router.get("/callback", async (req: Request, res: Response) => {
  try {
    const code = req.query.code;
    const state = req.query.state;
    const cookie = req.cookies?.lynq_kick_oauth;

console.log("Kick callback check", {
  hasCode: typeof code === "string",
  hasState: typeof state === "string",
  hasCookie: typeof cookie === "string",
});

    res.clearCookie("lynq_kick_oauth", cookieOptions);

    if (
      typeof code !== "string" ||
      typeof state !== "string" ||
      typeof cookie !== "string"
    ) {
      return res.status(400).json({
        error: "Kick connection was canceled or expired.",
      });
    }

    const connection = JSON.parse(
      decrypt(cookie)
    ) as KickConnectionState;

    if (
      !connection.userId ||
      !connection.verifier ||
      connection.state !== state ||
      connection.expiresAt <= Date.now()
    ) {
      return res.status(400).json({
        error: "Invalid or expired Kick connection.",
      });
    }

    if (!(await canConnect(connection.userId))) {
      return res.status(403).json({
        error: "A verified LynQ account is required.",
      });
    }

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
      return res.status(502).json({
        error: "Kick could not complete authorization.",
      });
    }

    const tokens = await tokenResponse.json() as KickTokenResponse;

    if (
      !tokens.access_token ||
      !tokens.refresh_token ||
      !Number.isFinite(tokens.expires_in) ||
      tokens.expires_in <= 0
    ) {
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
      return res.status(502).json({
        error: "Unable to retrieve your Kick channel.",
      });
    }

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
  return res.status(502).json({
    error: "Kick live notifications could not be subscribed.",
  });
}

const subscriptionResult = await subscriptionResponse.json() as {
  data?: { subscription_id?: string; error?: string }[];
};

if (
  !subscriptionResult.data?.some(
    (item) => item.subscription_id && !item.error
  )
) {
  return res.status(502).json({
    error: "Kick live notification subscription failed.",
  });
}

    const frontendUrl = env.FRONTEND_URL;

    if (frontendUrl) {
      const returnUrl = new URL(frontendUrl);
      returnUrl.searchParams.set("kick", "connected");
      return res.redirect(returnUrl.toString());
    }

    return res.json({
      message: "Kick account connected successfully.",
    });
  } catch (error) {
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

export default router;