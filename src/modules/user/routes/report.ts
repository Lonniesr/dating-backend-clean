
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
   ALLOWED REPORT REASONS
========================= */

const REPORT_REASONS = [
  "Fake profile or impersonation",
  "Harassment or abusive behavior",
  "Scam or solicitation",
  "Inappropriate content",
  "Suspected underage member",
  "Other",
];

const MAX_DESCRIPTION_LENGTH = 1000;

/* =========================
   REPORT USER
========================= */

router.post(
  "/",
  requireUser,
  async (req: AuthRequest, res: Response) => {
    try {
      const userId = req.user?.id;
      const { targetId, reason, description } = req.body;

      /* AUTHENTICATION */

      if (!userId) {
        return res.status(401).json({
          error: "Unauthorized",
        });
      }

      /* VALIDATION */

      if (
        typeof targetId !== "string" ||
        !targetId.trim() ||
        typeof reason !== "string" ||
        !reason.trim()
      ) {
        return res.status(400).json({
          error: "Missing required fields",
        });
      }

      const reportedId = targetId.trim();
      const reportReason = reason.trim();

      /* PREVENT SELF REPORTING */

      if (userId === reportedId) {
        return res.status(400).json({
          error: "You cannot report yourself",
        });
      }

      /* VALIDATE REPORT REASON */

      if (!REPORT_REASONS.includes(reportReason)) {
        return res.status(400).json({
          error: "Invalid report reason",
        });
      }

      /* VALIDATE DESCRIPTION */

      if (
        description !== undefined &&
        description !== null &&
        typeof description !== "string"
      ) {
        return res.status(400).json({
          error: "Invalid report description",
        });
      }

      const reportDescription =
        typeof description === "string"
          ? description.trim()
          : "";

      if (
        reportDescription.length > MAX_DESCRIPTION_LENGTH
      ) {
        return res.status(400).json({
          error: "Description cannot exceed 1000 characters",
        });
      }

      /* VERIFY REPORTED MEMBER EXISTS */

      const targetUser = await prisma.user.findUnique({
        where: {
          id: reportedId,
        },
        select: {
          id: true,
        },
      });

      if (!targetUser) {
        return res.status(404).json({
          error: "Member not found",
        });
      }

      /* PREVENT RECENT DUPLICATE REPORTS */

      const twentyFourHoursAgo = new Date(
        Date.now() - 24 * 60 * 60 * 1000
      );

      const existingReport = await prisma.report.findFirst({
        where: {
          reporterId: userId,
          reportedId,
          reason: reportReason,
          createdAt: {
            gte: twentyFourHoursAgo,
          },
        },
        select: {
          id: true,
        },
      });

      if (existingReport) {
        return res.status(409).json({
          code: "REPORT_ALREADY_SUBMITTED",
          error: "You have already submitted this report recently.",
        });
      }

      /* CREATE REPORT */

      await prisma.report.create({
        data: {
          reporterId: userId,
          reportedId,
          reason: reportReason,
          description: reportDescription || null,
          status: "pending",
        },
      });

      return res.status(201).json({
        success: true,
        message:
          "Your report has been submitted to the LynQ Team for review.",
      });
    } catch (err) {
      console.error("REPORT ERROR:", err);

      return res.status(500).json({
        error: "Failed to report user",
      });
    }
  }
);

export default router;
