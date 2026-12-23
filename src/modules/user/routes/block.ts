
import { Router, Request, Response } from "express";
import prisma from "../../../prisma";
import { requireUser } from "../../../middleware/requireUser";

const router = Router();

type AuthRequest = Request & {
  user?: {
    id: string;
  };
};

/* =========================
   BLOCK USER
========================= */

router.post(
  "/",
  requireUser,
  async (req: AuthRequest, res: Response) => {
    try {
      const userId = req.user?.id;
      const { targetId } = req.body;

      if (!userId) {
        return res.status(401).json({
          error: "Unauthorized",
        });
      }

      if (typeof targetId !== "string" || !targetId.trim()) {
        return res.status(400).json({
          error: "Invalid targetId",
        });
      }

      if (userId === targetId) {
        return res.status(400).json({
          error: "You cannot block yourself",
        });
      }

      const target = await prisma.user.findUnique({
        where: { id: targetId },
        select: { id: true },
      });

      if (!target) {
        return res.status(404).json({
          error: "User not found",
        });
      }

      await prisma.block.upsert({
        where: {
          blockerId_blockedId: {
            blockerId: userId,
            blockedId: targetId,
          },
        },
        update: {},
        create: {
          blockerId: userId,
          blockedId: targetId,
        },
      });

      return res.json({
        success: true,
        message: "User blocked successfully",
      });
    } catch (err) {
      console.error("BLOCK ERROR:", err);

      return res.status(500).json({
        error: "Failed to block user",
      });
    }
  }
);

/* =========================
   GET BLOCKED USERS
========================= */

router.get(
  "/",
  requireUser,
  async (req: AuthRequest, res: Response) => {
    try {
      const userId = req.user?.id;

      if (!userId) {
        return res.status(401).json({
          error: "Unauthorized",
        });
      }

      res.setHeader("Cache-Control", "no-store");

      const blocks = await prisma.block.findMany({
        where: {
          blockerId: userId,
        },
        orderBy: {
          createdAt: "desc",
        },
        select: {
          id: true,
          blockedId: true,
          createdAt: true,
          blocked: {
            select: {
              id: true,
              username: true,
              name: true,
            },
          },
        },
      });

      return res.json(blocks);
    } catch (err) {
      console.error("GET BLOCKED USERS ERROR:", err);

      return res.status(500).json({
        error: "Failed to load blocked users",
      });
    }
  }
);

/* =========================
   UNBLOCK USER
========================= */

router.delete(
  "/:targetId",
  requireUser,
  async (req: AuthRequest, res: Response) => {
    try {
      const userId = req.user?.id;
      const targetId = req.params.targetId;

      if (!userId) {
        return res.status(401).json({
          error: "Unauthorized",
        });
      }

      if (typeof targetId !== "string" || !targetId.trim()) {
        return res.status(400).json({
          error: "Invalid targetId",
        });
      }

      await prisma.block.deleteMany({
        where: {
          blockerId: userId,
          blockedId: targetId,
        },
      });

      return res.json({
        success: true,
        message: "User unblocked successfully",
      });
    } catch (err) {
      console.error("UNBLOCK ERROR:", err);

      return res.status(500).json({
        error: "Failed to unblock user",
      });
    }
  }
);

export default router;
