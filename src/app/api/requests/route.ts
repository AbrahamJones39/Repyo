import { auth } from "@/lib/auth";
import { findMatchingAdmin } from "@/lib/admin-matching";
import { resolveHealthcareSite } from "@/lib/facility-routing";
import { db } from "@/lib/db";
import { encryptPHI, encryptDate } from "@/lib/encryption";
import { assignRepToRequest, findEligibleReps } from "@/lib/routing-engine";
import { createSalesforceCase, findCompanyByManufacturer, lookupPatientDevice } from "@/lib/salesforce";
import { createRequestSchemaForPhi } from "@/lib/validations";
import { getProviderAccess } from "@/lib/provider-access";
import { getDelegatedAdminIdsForRep } from "@/lib/admin-matching";
import { logRoutingEvent, safeStatusNote } from "@/lib/security/audit";
import {
  sanitizeRequestForUser,
  toSessionUser,
} from "@/lib/security/sanitize-request";
import { canAccessRequestRecord, canViewRequestPhi } from "@/lib/security/authorization";
import { activeVerifiedProviderShares, isSharedWithActiveProvider, publicRequestActivity, sharedWithProviderWhere } from "@/lib/request-shares";
import { RequestUrgency } from "@prisma/client";
import { NextResponse } from "next/server";

export async function GET() {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    if (session.user.role === "COMPANY_ADMIN" && !session.user.companyId) {
      return NextResponse.json({ error: "Company not found" }, { status: 403 });
    }

    if (session.user.role === "REP" || session.user.role === "COMPANY_ADMIN") {
      const { escalateMissedRequests } = await import("@/lib/escalation");
      await escalateMissedRequests().catch(() => undefined);
    }

    let where: Record<string, unknown> = {};

    if (session.user.role === "PROVIDER") {
      const profile = await db.providerProfile.findUnique({
        where: { userId: session.user.id },
        select: { organizationId: true, accountStatus: true },
      });
      const canReceiveShares = session.user.accountState === "VERIFIED"
        && profile?.accountStatus === "ACTIVE"
        && Boolean(profile.organizationId);
      where = canReceiveShares && profile?.organizationId
        ? {
            OR: [
              { providerId: session.user.id },
              sharedWithProviderWhere(session.user.id, profile.organizationId),
            ],
          }
        : { providerId: session.user.id };
    } else if (session.user.role === "REP") {
      const delegatedAdminIds = await getDelegatedAdminIdsForRep(session.user.id);
      where = {
        OR: [
          { assignedRepId: session.user.id },
          { initiatedByRepId: session.user.id },
          ...(delegatedAdminIds.length > 0
            ? [
                {
                  assignedAdminId: { in: delegatedAdminIds },
                  status: "REQUESTING",
                },
              ]
            : []),
        ],
      };
    } else if (session.user.role === "COMPANY_ADMIN") {
      const { getScopedRepIds, resolveAdminScope } = await import("@/lib/org-scope");
      const user = toSessionUser({
        id: session.user.id,
        role: session.user.role,
        companyId: session.user.companyId,
        accountState: session.user.accountState,
        adminPermissions: session.user.adminPermissions,
      });
      const scope = await resolveAdminScope(user);
      const scopedRepIds = await getScopedRepIds(user, scope);
      where = {
        companyId: session.user.companyId ?? undefined,
        OR: [
          { assignedAdminId: session.user.id },
          { escalatedToId: session.user.id },
          ...(scopedRepIds.length > 0
            ? [{ assignedRepId: { in: scopedRepIds } }]
            : []),
        ],
      };
    }

    const requests = await db.serviceRequest.findMany({
      where,
      include: {
        provider: { select: { id: true, name: true, phone: true, providerInfo: { select: { organizationId: true } } } },
        initiatedByRep: { select: { id: true, name: true, phone: true } },
        assignedRep: { select: { id: true, name: true, phone: true } },
        assignedAdmin: { select: { id: true, name: true } },
        company: { select: { id: true, name: true } },
        statusLogs: { orderBy: { createdAt: "desc" }, take: 20 },
        routingEvents: {
          orderBy: { createdAt: "desc" },
          take: 40,
          select: {
            id: true,
            eventType: true,
            createdAt: true,
            targetUserId: true,
            metadata: true,
            actor: { select: { name: true } },
          },
        },
        replies: {
          orderBy: { createdAt: "asc" },
          include: { author: { select: { id: true, name: true, role: true } } },
        },
        shares: {
          where: { revokedAt: null },
          include: {
            user: { select: { id: true, name: true, role: true, accountState: true, providerInfo: { select: { organizationId: true, accountStatus: true, jobTitle: true, facilityName: true, department: true } }, providerSiteMemberships: { select: { organizationId: true, department: true, site: { select: { name: true } } } } } },
            sharedBy: { select: { id: true, name: true } },
          },
          orderBy: { createdAt: "asc" },
        },
      },
      orderBy: { createdAt: "desc" },
      take: 50,
    });

    const user = toSessionUser({
      id: session.user.id,
      role: session.user.role,
      companyId: session.user.companyId,
      accountState: session.user.accountState,
      adminPermissions: session.user.adminPermissions,
    });

    const delegatedAdminIds =
      user.role === "REP" ? await getDelegatedAdminIdsForRep(user.id) : [];

    const scopedRepIds =
      user.role === "COMPANY_ADMIN"
        ? await (await import("@/lib/org-scope")).getScopedRepIds(user)
        : [];

    const requestsWithValidShares = requests.map((request) => ({
      ...request,
      shares: activeVerifiedProviderShares(request),
    }));

    const sanitized = requestsWithValidShares
      .filter((r) => canAccessRequestRecord(user, r, {
        delegatedAdminIds,
        scopedRepIds,
        isSharedWithUser: user.role === "PROVIDER" && r.providerId !== user.id &&
          isSharedWithActiveProvider(r.shares, user.id),
      }))
      .map((r) => {
        const myShare = r.shares.find((share) => share.userId === user.id && !share.revokedAt && share.requestAccess);
        const isSharedProvider = user.role === "PROVIDER" && r.providerId !== user.id && Boolean(myShare);
        const isDelegatedAdmin =
          user.role === "REP" &&
          Boolean(
            r.assignedAdminId && delegatedAdminIds.includes(r.assignedAdminId)
          );
        const shareOptions = { isDelegatedAdmin, isSharedProvider, sharedPhiAccess: Boolean(myShare?.phiAccess) };
        return {
          ...sanitizeRequestForUser(r, user, shareOptions),
          activity: publicRequestActivity(r, {
            includePhiEvents: canViewRequestPhi(user, r, shareOptions),
          }),
          isRequestOwner: r.providerId === user.id,
          isSharedWithMe: isSharedProvider,
          sharedWithMeBy: isSharedProvider ? myShare?.sharedBy.name ?? null : null,
          sharedWithMeReason: isSharedProvider ? myShare?.reason ?? null : null,
        };
      });

    return NextResponse.json(sanitized);
  } catch (error) {
    console.error("GET /api/requests error:", error);
    return NextResponse.json({ error: "Failed to load requests" }, { status: 500 });
  }
}

export async function POST(request: Request) {
  const session = await auth();
  if (
    !session?.user?.id ||
    !["PROVIDER", "REP"].includes(session.user.role)
  ) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const body = await request.json();

    const phiEnabled =
      session.user.role === "PROVIDER"
        ? (await getProviderAccess(session.user.id))?.canSubmitPhi ?? false
        : true;

    const schema = createRequestSchemaForPhi(phiEnabled);
    const parsed = schema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { error: "Validation failed", details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    const data = parsed.data;
    const isRepInitiated =
      session.user.role === "REP" || Boolean(data.repInitiated);

    if (isRepInitiated && session.user.role !== "REP") {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    let companyId = data.companyId;
    if (data.deviceManufacturer) {
      const manufacturerMatch = await findCompanyByManufacturer(data.deviceManufacturer);
      if (manufacturerMatch && manufacturerMatch.id !== companyId) {
        companyId = manufacturerMatch.id;
      }
    }

    let deviceName = data.deviceName;
    let deviceSerial = data.deviceSerial;
    let salesforceRecordId = data.salesforceRecordId;
    let crmLookupStatus = data.deviceName ? "FOUND" : "SKIPPED";

    if (
      data.deviceManufacturer &&
      data.patientName &&
      data.patientDOB &&
      !deviceName
    ) {
      const lookup = await lookupPatientDevice({
        patientName: data.patientName,
        patientDOB: data.patientDOB.slice(0, 10),
        manufacturer: data.deviceManufacturer,
      });
      crmLookupStatus = lookup.status;
      if (lookup.companyId) companyId = lookup.companyId;
      if (lookup.device) {
        deviceName = lookup.device.deviceName;
        deviceSerial = lookup.device.serialNumber;
        salesforceRecordId = lookup.salesforceRecordId ?? lookup.device.id;
      }
    }

    const dob =
      data.patientDOB && data.patientDOB.length === 10
        ? new Date(`${data.patientDOB}T00:00:00.000Z`)
        : data.patientDOB
          ? new Date(data.patientDOB)
          : null;

    const providerProfile =
      session.user.role === "PROVIDER"
        ? await db.providerProfile.findUnique({
            where: { userId: session.user.id },
          })
        : null;

    const zipCode = data.facilityZipCode.slice(0, 5);
    const resolvedSite = await resolveHealthcareSite({
      healthcareSiteId: data.healthcareSiteId,
      facilityName: data.facilityName,
      facilityZip: zipCode,
    });
    const matchedAdmin = await findMatchingAdmin(companyId, resolvedSite);

    const urgency: RequestUrgency =
      data.urgency ??
      (() => {
        const scheduled = new Date(data.scheduledAt);
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const day = new Date(scheduled);
        day.setHours(0, 0, 0, 0);
        return day.getTime() === today.getTime() ? "ASAP" : "SCHEDULED";
      })();

    const scheduledAt = new Date(data.scheduledAt);
    const routingCriteria = {
      companyId,
      facilityName: data.facilityName,
      healthcareSiteId: resolvedSite?.id ?? data.healthcareSiteId ?? null,
      facilityLat: resolvedSite?.lat ?? data.facilityLat,
      facilityLng: resolvedSite?.lng ?? data.facilityLng,
      facilityState: resolvedSite?.state ?? null,
      facilityZip: zipCode,
      product: data.product ?? deviceName,
      procedureType: data.procedureType ?? null,
      scheduledAt,
    };

    const assignRepId = isRepInitiated
      ? data.assignRepId ?? data.preferredRepId ?? null
      : data.preferredRepId ?? null;

    // Auto routes to a manager who elected this location, not the closest rep.

    if (assignRepId) {
      const eligible = await findEligibleReps({
        ...routingCriteria,
        preferredRepId: assignRepId,
      });
      if (!eligible.some((r) => r.userId === assignRepId)) {
        return NextResponse.json(
          {
            error:
              "The selected rep isn't available for this procedure, product and time. Choose another rep.",
          },
          { status: 400 }
        );
      }
    }

    if (!assignRepId && !matchedAdmin) {
      return NextResponse.json(
        {
          error:
            "No company manager has selected this facility for team coverage. Choose an available rep or ask a company manager to add this facility to their coverage.",
        },
        { status: 409 }
      );
    }

    const serviceRequest = await db.serviceRequest.create({
      data: {
        providerId: session.user.role === "PROVIDER" ? session.user.id : null,
        initiatedByRepId: isRepInitiated ? session.user.id : null,
        companyId,
        assignedAdminId: matchedAdmin?.id ?? null,
        assignedRepId: assignRepId,
        healthcareSiteId: resolvedSite?.id ?? data.healthcareSiteId ?? null,
        facilityName: data.facilityName,
        facilityAddr: data.facilityAddr,
        facilityPhone: data.facilityPhone,
        facilityContactName: data.facilityContactName,
        facilityContactPhone: data.facilityContactPhone,
        facilityLat: resolvedSite?.lat ?? data.facilityLat,
        facilityLng: resolvedSite?.lng ?? data.facilityLng,
        facilityZipCode: zipCode,
        department: data.department,
        requesterName: data.requesterName,
        requesterPhone: data.requesterPhone,
        requesterEmail: data.requesterEmail,
        requesterFax: data.requesterFax,
        patientNameEnc: data.patientName ? encryptPHI(data.patientName) : null,
        patientDOBEnc: dob ? encryptDate(dob) : null,
        patientRoomEnc: data.patientRoom ? encryptPHI(data.patientRoom) : null,
        deviceManufacturer: data.deviceManufacturer,
        deviceNameEnc: deviceName ? encryptPHI(deviceName) : null,
        deviceSerialEnc: deviceSerial ? encryptPHI(deviceSerial) : null,
        salesforceRecordId: salesforceRecordId ?? null,
        crmLookupStatus,
        procedureType: data.procedureType ?? deviceName ?? null,
        requestType: data.requestType,
        product: data.product ?? deviceName ?? null,
        urgency,
        scheduledAt,
        notes: data.notes,
        status: "REQUESTING",
      },
    });

    const providerOrgId = providerProfile?.organizationId ?? null;

    await logRoutingEvent({
      requestId: serviceRequest.id,
      eventType: "REQUEST_CREATED",
      actorId: session.user.id,
      actorRole: session.user.role,
      organizationId: providerOrgId,
      companyId,
    });

    await logRoutingEvent({
      requestId: serviceRequest.id,
      eventType: "ROUTING_SELECTED_COMPANY",
      companyId,
      metadata: {
        healthcareSiteId: resolvedSite?.id ?? null,
        facilityName: data.facilityName,
      },
    });

    if (matchedAdmin) {
      await logRoutingEvent({
        requestId: serviceRequest.id,
        eventType: "ADMIN_MATCHED",
        targetUserId: matchedAdmin.id,
        companyId,
        metadata: {
          healthcareSiteId: resolvedSite?.id ?? null,
          facilityName: resolvedSite?.name ?? data.facilityName,
        },
      });
    }

    const repNote = assignRepId
      ? isRepInitiated
        ? "Rep-initiated request assigned on creation"
        : "Provider requested a specific rep"
      : null;

    await db.requestStatusLog.create({
      data: {
        requestId: serviceRequest.id,
        status: serviceRequest.status,
        note: safeStatusNote(
          repNote ??
            (crmLookupStatus === "FOUND"
              ? "CRM device lookup succeeded"
              : matchedAdmin
                ? `Routed to admin covering ${resolvedSite?.name ?? data.facilityName}`
                : "Request submitted — awaiting admin assignment")
        ),
      },
    });

    const salesforceCaseId = await createSalesforceCase({
      companyId,
      requestId: serviceRequest.id,
      subject: `GoRepYo request ${serviceRequest.id.slice(0, 8)}`,
      description: [
        `Request ID: ${serviceRequest.id}`,
        `Manufacturer: ${data.deviceManufacturer ?? "N/A"}`,
        `Scheduled: ${scheduledAt.toISOString()}`,
        "Patient identifiers stored in GoRepYo only.",
      ].join("\n"),
    });

    if (salesforceCaseId) {
      await db.serviceRequest.update({
        where: { id: serviceRequest.id },
        data: { salesforceCaseId },
      });
    }

    if (providerProfile && session.user.role === "PROVIDER") {
      await db.providerProfile.update({
        where: { userId: session.user.id },
        data: {
          facilityName: data.facilityName,
          facilityAddress: data.facilityAddr,
          facilityContactName: data.facilityContactName,
          facilityContactPhone: data.facilityContactPhone,
          department: data.department ?? providerProfile.department,
          zipCode: zipCode,
          requesterPhone: data.requesterPhone,
          requesterFax: data.requesterFax ?? providerProfile.requesterFax,
        },
      });
    }

    if (assignRepId) {
      const assignResult = await assignRepToRequest(
        serviceRequest.id,
        assignRepId,
        routingCriteria,
        { id: session.user.id, role: session.user.role }
      );
      if (!assignResult.assigned) {
        await db.serviceRequest.delete({ where: { id: serviceRequest.id } });
        return NextResponse.json(
          { error: assignResult.error ?? "Failed to assign rep" },
          { status: 400 }
        );
      }
    } else if (matchedAdmin) {
      const { startCoverageAlert } = await import("@/lib/coverage-alerts");
      await db.serviceRequest.update({
        where: { id: serviceRequest.id },
        data: {
          assignedAdminId: matchedAdmin.id,
          assignedAt: new Date(),
        },
      });
      await startCoverageAlert(serviceRequest.id);
    }

    const sessionUser = toSessionUser({
      id: session.user.id,
      role: session.user.role,
      companyId: session.user.companyId,
      accountState: session.user.accountState,
      adminPermissions: session.user.adminPermissions,
    });

    return NextResponse.json(
      {
        request: sanitizeRequestForUser(
          await db.serviceRequest.findUniqueOrThrow({
            where: { id: serviceRequest.id },
          }),
          sessionUser
        ),
        matchedAdmin: matchedAdmin
          ? { id: matchedAdmin.id, name: matchedAdmin.name }
          : null,
      },
      { status: 201 }
    );
  } catch (error) {
    console.error("POST /api/requests error:", error);
    return NextResponse.json({ error: "Failed to create request" }, { status: 500 });
  }
}
