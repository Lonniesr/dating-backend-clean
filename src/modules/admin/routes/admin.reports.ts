
import { Router, Request, Response } from "express";
import prisma from "../../../prisma";
import { requireAdmin } from "../../../middleware/requireAdmin";

const router = Router();

const REPORT_STATUSES = [
  "pending",
  "investigating",
  "resolved",
  "dismissed",
];

const MAX_ADMIN_NOTES_LENGTH = 5000;

/* =========================
   ADMIN PROTECTION
========================= */

router.use(requireAdmin);

router.use((_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

/* =========================
   REPORT MEMBER DETAILS
========================= */

async function getReportMembers(ids: string[]) {
  const users = await prisma.user.findMany({
    where: {
      id: {
        in: [...new Set(ids)],
      },
    },
    select: {
      id: true,
      name: true,
      username: true,
      email: true,
      verified: true,
      banned: true,
      shadowBanned: true,
      role: true,
    },
  });

  return new Map(users.map((user) => [user.id, user]));
}

/* =========================
   GET ALL REPORTS
   GET /api/admin/reports
========================= */

router.get("/", async (req: Request, res: Response) => {
  try {
    const page = Math.max(
      1,
      Math.min(
        100000,
        parseInt(String(req.query.page || "1"), 10) || 1
      )
    );

    const limit = Math.min(
      100,
      Math.max(
        1,
        parseInt(String(req.query.limit || "20"), 10) || 20
      )
    );

    const status =
      typeof req.query.status === "string"
        ? req.query.status.trim().toLowerCase()
        : "all";

    if (
      status !== "all" &&
      !REPORT_STATUSES.includes(status)
    ) {
      return res.status(400).json({
        error: "Invalid report status",
      });
    }

    const where =
      status === "all" ? {} : { status };

    const [reports, total] = await Promise.all([
      prisma.report.findMany({
        where,
        orderBy: [
          { createdAt: "desc" },
          { id: "desc" },
        ],
        skip: (page - 1) * limit,
        take: limit,
      }),

      prisma.report.count({ where }),
    ]);

    const memberIds = reports.flatMap((report) => [
      report.reporterId,
      report.reportedId,
      ...(report.reviewedBy ? [report.reviewedBy] : []),
    ]);

    const members = await getReportMembers(memberIds);

    const formattedReports = reports.map((report) => ({
      ...report,

      reporter:
        members.get(report.reporterId) || null,

      reported:
        members.get(report.reportedId) || null,

      reviewer: report.reviewedBy
        ? members.get(report.reviewedBy) || null
        : null,
    }));

    return res.json({
      reports: formattedReports,
      total,
      page,
      limit,
      pages: Math.ceil(total / limit),
    });
  } catch (err) {
    console.error("ADMIN REPORT LIST ERROR:", err);

    return res.status(500).json({
      error: "Failed to load reports",
    });
  }
});

/* =========================
   REPORT COUNTS
   GET /api/admin/reports/count
========================= */

router.get("/count", async (_req: Request, res: Response) => {
  try {
    const [
      pending,
      investigating,
      resolved,
      dismissed,
      total,
    ] = await Promise.all([
      prisma.report.count({
        where: { status: "pending" },
      }),

      prisma.report.count({
        where: { status: "investigating" },
      }),

      prisma.report.count({
        where: { status: "resolved" },
      }),

      prisma.report.count({
        where: { status: "dismissed" },
      }),

      prisma.report.count(),
    ]);

    return res.json({
      pending,
      investigating,
      resolved,
      dismissed,
      total,
      active: pending + investigating,
    });
  } catch (err) {
    console.error("ADMIN REPORT COUNT ERROR:", err);

    return res.status(500).json({
      error: "Failed to load report counts",
    });
  }
});

/* =========================
   GET SINGLE REPORT
   GET /api/admin/reports/:id
========================= */

router.get(
  "/:id",
  async (req: Request<{ id: string }>, res: Response) => {
    try {
      const report = await prisma.report.findUnique({
        where: {
          id: req.params.id,
        },
      });

      if (!report) {
        return res.status(404).json({
          error: "Report not found",
        });
      }

      const memberIds = [
        report.reporterId,
        report.reportedId,
        ...(report.reviewedBy ? [report.reviewedBy] : []),
      ];

      const members = await getReportMembers(memberIds);

      return res.json({
        ...report,

        reporter:
          members.get(report.reporterId) || null,

        reported:
          members.get(report.reportedId) || null,

        reviewer: report.reviewedBy
          ? members.get(report.reviewedBy) || null
          : null,
      });
    } catch (err) {
      console.error("ADMIN REPORT DETAIL ERROR:", err);

      return res.status(500).json({
        error: "Failed to load report",
      });
    }
  }
);

/* =========================
   UPDATE REPORT
   PATCH /api/admin/reports/:id
========================= */

router.patch(
  "/:id",
  async (req: Request<{ id: string }>, res: Response) => {
    try {
      const adminId = req.user?.id;
      const { status, adminNotes } = req.body || {};

      if (!adminId) {
        return res.status(401).json({
          error: "Unauthorized",
        });
      }

      if (
        status === undefined &&
        adminNotes === undefined
      ) {
        return res.status(400).json({
          error: "No report changes provided",
        });
      }

      if (
        status !== undefined &&
        (
          typeof status !== "string" ||
          !REPORT_STATUSES.includes(status)
        )
      ) {
        return res.status(400).json({
          error: "Invalid report status",
        });
      }

      if (
        adminNotes !== undefined &&
        adminNotes !== null &&
        typeof adminNotes !== "string"
      ) {
        return res.status(400).json({
          error: "Invalid administrative notes",
        });
      }

      const notes =
        typeof adminNotes === "string"
          ? adminNotes.trim()
          : null;

      if (
        notes &&
        notes.length > MAX_ADMIN_NOTES_LENGTH
      ) {
        return res.status(400).json({
          error:
            "Administrative notes cannot exceed 5000 characters",
        });
      }

      const result = await prisma.report.updateMany({
        where: {
          id: req.params.id,
        },

        data: {
          ...(status !== undefined
            ? { status }
            : {}),

          ...(adminNotes !== undefined
            ? { adminNotes: notes || null }
            : {}),

          reviewedBy: adminId,
          reviewedAt: new Date(),
        },
      });

      if (result.count === 0) {
        return res.status(404).json({
          error: "Report not found",
        });
      }

      const updatedReport =
        await prisma.report.findUnique({
          where: {
            id: req.params.id,
          },
        });

      return res.json({
        success: true,
        message: "Report updated successfully",
        report: updatedReport,
      });
    } catch (err) {
      console.error("ADMIN REPORT UPDATE ERROR:", err);

      return res.status(500).json({
        error: "Failed to update report",
      });
    }
  }
);

export default router;
