import { CollaborationScoreService } from "./collaboration-score.service";

/** A Mongoose-style query mock: .select/.sort/.lean chain to the value. */
function q(value: any) {
  const chain: any = {
    select: jest.fn(() => chain),
    sort: jest.fn(() => chain),
    lean: jest.fn().mockResolvedValue(value),
    then: (res: any, rej: any) => Promise.resolve(value).then(res, rej),
  };
  return chain;
}

describe("CollaborationScoreService", () => {
  let service: CollaborationScoreService;
  let auditModel: any;
  let influencerModel: any;
  let brandModel: any;
  let photographerModel: any;
  let profileVerificationService: any;
  let rulesService: any;
  let aiService: any;
  let settingsService: any;
  let paymentModel: any;
  let transactionModel: any;
  let connectionModel: any;
  let syncStatusModel: any;
  let razorpayService: any;
  let metaOAuthService: any;
  let socialVerification: any;
  let creatorInsights: any;
  let youtubeCollector: any;

  const fakeProfile = {
    _id: "user-1",
    profileImages: [{ url: "https://cdn/img.jpg" }],
    socialMedia: [{ platform: "YouTube", handle: "test" }],
    categories: ["Fashion"],
    payout: { upiId: "x@upi" },
  };

  const createdDoc = {
    toObject: () => ({ collaborationScore: 0, aiUsed: false, aiAnalysis: null }),
  };

  beforeEach(() => {
    auditModel = {
      findOne: jest.fn().mockReturnValue({
        select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(null) }),
        lean: jest.fn().mockResolvedValue(null),
      }),
      updateOne: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({}),
      create: jest.fn().mockResolvedValue(createdDoc),
      find: jest.fn(),
      countDocuments: jest.fn().mockResolvedValue(0),
      exists: jest.fn().mockResolvedValue(null),
      aggregate: jest.fn(),
    };
    influencerModel = {
      findById: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(fakeProfile) }),
      updateOne: jest.fn(),
      findByIdAndUpdate: jest.fn(),
    };
    brandModel = { findById: jest.fn(), updateOne: jest.fn(), findByIdAndUpdate: jest.fn() };
    photographerModel = { findById: jest.fn(), updateOne: jest.fn(), findByIdAndUpdate: jest.fn() };

    profileVerificationService = {
      getCompletionSnapshot: jest.fn().mockResolvedValue({
        userType: "Influencer",
        completion: 80,
        flags: [],
      }),
      buildEligibility: jest.fn().mockReturnValue({ eligible: true, blockers: [] }),
    };
    rulesService = {
      computeScores: jest.fn().mockReturnValue({
        profileCompletenessScore: 80,
        contentQualityScore: 0,
        postingConsistencyScore: 0,
        professionalBrandingScore: 50,
        campaignReadinessScore: 100,
        collaborationScore: 60,
        portfolioScore: null,
        campaignReadiness: "Partially Ready",
        trendstarzRecommended: false,
        pricingSuggestion: { reelPrice: 1500, storyPrice: 600, videoPrice: 2700, currency: "INR", basis: "" },
        categoryMatch: ["Fashion"],
        strengths: [],
        improvements: [],
        recommendations: [],
      }),
      computePreviewScores: jest.fn().mockReturnValue({
        contentQualityScore: 60,
        postingConsistencyScore: 50,
        previewScore: 56,
      }),
      platformMiniScore: jest.fn().mockReturnValue(0),
    };
    aiService = { analyzeContentSync: jest.fn() };
    settingsService = {
      getSettings: jest.fn().mockResolvedValue({
        aiEnabled: false,
        aiModel: "claude-sonnet-5",
        anonymousPreviewEnabled: true,
        freeAuditCount: 1,
        platformsEnabled: { instagram: true, youtube: true, facebook: true, linkedin: true },
        reanalysisCooldownDays: 0,
        reanalysisFeeRupees: 99,
        analytics: {
          trackAuditCost: true,
          trackAverageScore: true,
          trackPlatformUsage: true,
          trackAuditHistory: true,
        },
      }),
    };
    paymentModel = {
      deleteMany: jest.fn().mockResolvedValue({}),
      create: jest.fn().mockResolvedValue({}),
      findOne: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(null) }),
      updateOne: jest.fn().mockResolvedValue({}),
      find: jest.fn().mockReturnValue({
        sort: jest.fn().mockReturnValue({
          select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
        }),
      }),
    };
    transactionModel = { create: jest.fn().mockResolvedValue({}), updateMany: jest.fn().mockResolvedValue({}) };
    connectionModel = {
      find: jest.fn().mockReturnValue({ select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }) }),
      findOne: jest.fn().mockReturnValue({
        select: jest.fn().mockResolvedValue(null),
        lean: jest.fn().mockResolvedValue(null),
      }),
      findOneAndUpdate: jest.fn().mockResolvedValue({}),
      deleteOne: jest.fn().mockResolvedValue({}),
      exists: jest.fn().mockResolvedValue(null),
    };
    syncStatusModel = {
      findOne: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(null) }),
      updateOne: jest.fn().mockResolvedValue({}),
    };
    razorpayService = {
      createOrder: jest.fn().mockResolvedValue({ orderId: "order_1", amount: 9900, currency: "INR", keyId: "key_1" }),
      verifySignature: jest.fn().mockReturnValue(true),
    };
    metaOAuthService = {
      isConfigured: jest.fn().mockReturnValue(true),
      getAuthorizationUrl: jest.fn().mockReturnValue("https://facebook.com/dialog/oauth?..."),
      exchangeCodeForToken: jest.fn().mockResolvedValue({ accessToken: "short", expiresInSeconds: 3600 }),
      exchangeForLongLivedToken: jest.fn().mockResolvedValue({ accessToken: "long", expiresInSeconds: 5184000 }),
      fetchFacebookPages: jest.fn().mockResolvedValue([]),
      fetchInstagramAccounts: jest
        .fn()
        .mockResolvedValue([{ id: "ig-1", pageId: "page-1", username: "creator_handle", followersCount: 1000 }]),
      fetchMetaUserId: jest.fn().mockResolvedValue("55"),
      revokePermissions: jest.fn().mockResolvedValue(true),
    };
    creatorInsights = { refreshUser: jest.fn().mockResolvedValue(undefined), latestMetaFollowers: jest.fn().mockResolvedValue(new Map()) };
    socialVerification = { statusesForProfiles: jest.fn().mockResolvedValue(new Map()) };
    youtubeCollector = { platform: "YouTube" as const, collect: jest.fn().mockResolvedValue(null) };
    const instagramCollector = { platform: "Instagram" as const, collect: jest.fn().mockResolvedValue(null) } as any;
    const facebookCollector = { platform: "Facebook" as const, collect: jest.fn().mockResolvedValue(null) } as any;
    const linkedinCollector = { platform: "LinkedIn" as const, collect: jest.fn().mockResolvedValue(null) };

    service = new CollaborationScoreService(
      auditModel,
      influencerModel,
      brandModel,
      photographerModel,
      paymentModel,
      transactionModel,
      connectionModel,
      syncStatusModel,
      profileVerificationService,
      rulesService,
      aiService,
      settingsService,
      razorpayService,
      metaOAuthService,
      socialVerification,
      creatorInsights,
      youtubeCollector,
      instagramCollector,
      facebookCollector,
      linkedinCollector,
    );
  });

  it("never writes to the Influencer/Brand/Photographer collections — reads only", async () => {
    await service.runAudit("user-1", "influencer", "USER");

    expect(influencerModel.findById).toHaveBeenCalled();
    expect(influencerModel.updateOne).not.toHaveBeenCalled();
    expect(influencerModel.findByIdAndUpdate).not.toHaveBeenCalled();
    expect(brandModel.updateOne).not.toHaveBeenCalled();
    expect(photographerModel.updateOne).not.toHaveBeenCalled();
  });

  it("never calls the AI service when aiEnabled is false, and persists aiUsed:false/aiAnalysis:null", async () => {
    await service.runAudit("user-1", "influencer", "USER");

    expect(aiService.analyzeContentSync).not.toHaveBeenCalled();
    const createCallArg = auditModel.create.mock.calls[0][0];
    expect(createCallArg.aiUsed).toBe(false);
    expect(createCallArg.aiAnalysis).toBeNull();
    expect(createCallArg.aiModel).toBeNull();
  });

  it("with AI on, only a paid re-check calls AI; the number stays the standard score and the review is saved beside it", async () => {
    settingsService.getSettings.mockResolvedValue({
      aiEnabled: true,
      aiModel: "claude-sonnet-5",
      anonymousPreviewEnabled: true,
      freeAuditCount: 1,
      platformsEnabled: { instagram: true, youtube: true, facebook: true, linkedin: true },
      reanalysisCooldownDays: 0,
      reanalysisFeeRupees: 99,
      analytics: { trackAuditCost: true, trackAverageScore: true, trackPlatformUsage: true, trackAuditHistory: true },
    });
    const aiResult = {
      captionQuality: { score: 80, notes: "" },
      brandSafety: { score: 100, riskFlags: [], notes: "" },
      contentCategory: { primary: "Fashion", secondary: [], confidence: 0.9 },
      visualBrandingNotes: "",
      postingToneConsistency: { score: 70, notes: "" },
      overallContentQualityScore: 75,
      strengths: [],
      improvements: [],
    };
    aiService.analyzeContentSync.mockResolvedValue({
      result: aiResult,
      inputTokens: 100,
      outputTokens: 50,
      costUsd: 0.001,
    });

    // Free checks of every kind never call AI, even with the switch on.
    await service.runAudit("user-1", "influencer", "USER");
    await service.runAudit("user-1", "influencer", "SYSTEM_CONNECT", { isPaid: false, connectPlatform: "instagram" });
    await service.runAudit("user-1", "influencer", "ADMIN");
    await service.runAudit("user-1", "influencer", "SYSTEM_NIGHTLY");
    expect(aiService.analyzeContentSync).not.toHaveBeenCalled();
    for (const [doc] of auditModel.create.mock.calls) {
      expect(doc.aiUsed).toBe(false);
      expect(doc.scoringMethod).toBe("standard");
    }
    auditModel.create.mockClear();
    rulesService.computeScores.mockClear();

    // The paid re-check (as the payment completes it) uses AI.
    await service.runAudit("user-1", "influencer", "USER", { skipFreeGate: true, isPaid: true });

    expect(aiService.analyzeContentSync).toHaveBeenCalledTimes(1);
    const computeArg = rulesService.computeScores.mock.calls[0][0];
    expect(computeArg.aiResult).toBeNull(); // AI never changes the number
    const createCallArg = auditModel.create.mock.calls[0][0];
    expect(createCallArg.aiUsed).toBe(true);
    expect(createCallArg.aiAnalysis).toEqual(aiResult);
    expect(createCallArg.scoringMethod).toBe("standard+ai");
    expect(createCallArg.collaborationScore).toBe(60); // the standard score
    expect(createCallArg.aiCostUsd).toBe(0.001);
  });

  it("a paid re-check with AI off is a standard score", async () => {
    await service.runAudit("user-1", "influencer", "USER", { skipFreeGate: true, isPaid: true });
    expect(aiService.analyzeContentSync).not.toHaveBeenCalled();
    expect(auditModel.create.mock.calls[0][0].scoringMethod).toBe("standard");
  });

  it("increments version and marks the previous audit non-current instead of overwriting history", async () => {
    auditModel.findOne.mockReturnValue(q({ _id: "old-doc", version: 3, isCurrent: true }));

    await service.runAudit("user-1", "influencer", "USER");

    const createCallArg = auditModel.create.mock.calls[0][0];
    expect(createCallArg.version).toBe(4);
    expect(createCallArg.isCurrent).toBe(true);
    // Older versions are retired only after the new one is saved.
    const [filter, update] = auditModel.updateMany.mock.calls[0];
    expect(filter).toMatchObject({ userId: "user-1", isCurrent: true });
    expect(update).toEqual({ $set: { isCurrent: false } });
    expect(auditModel.create.mock.invocationCallOrder[0]).toBeLessThan(
      auditModel.updateMany.mock.invocationCallOrder[0],
    );
  });

  it("keeps the previous score current when saving the new one fails", async () => {
    auditModel.findOne.mockReturnValue(q({ _id: "old-doc", version: 3, isCurrent: true }));
    auditModel.create.mockRejectedValueOnce(new Error("db down"));
    await expect(service.runAudit("user-1", "influencer", "USER")).rejects.toThrow("db down");
    expect(auditModel.updateMany).not.toHaveBeenCalled();
    expect(auditModel.updateOne).not.toHaveBeenCalled();
  });

  describe("paid re-analysis gating", () => {
    it("allows a direct run when no prior audit exists (first audit is free)", async () => {
      await expect(service.runAudit("user-1", "influencer", "USER")).resolves.toBeDefined();
      expect(auditModel.create).toHaveBeenCalled();
    });

    it("rejects a direct run with 402 once a prior audit already exists", async () => {
      auditModel.countDocuments.mockResolvedValue(1);

      await expect(service.runAudit("user-1", "influencer", "USER")).rejects.toMatchObject({
        status: 402,
      });
      expect(auditModel.create).not.toHaveBeenCalled();
    });

    it("skipFreeGate lets the paid-verification path run a 2nd+ audit", async () => {
      auditModel.countDocuments.mockResolvedValue(1);

      await expect(
        service.runAudit("user-1", "influencer", "USER", { skipFreeGate: true }),
      ).resolves.toBeDefined();
      expect(auditModel.create).toHaveBeenCalled();
    });

    it("admin/nightly triggers are exempt from the free-audit gate", async () => {
      auditModel.countDocuments.mockResolvedValue(1);

      await expect(service.runAudit("user-1", "influencer", "ADMIN")).resolves.toBeDefined();
      await expect(service.runAudit("user-1", "influencer", "SYSTEM_NIGHTLY")).resolves.toBeDefined();
    });

    it("respects an admin-raised freeAuditCount — a 2nd audit is still free when the limit is 2", async () => {
      settingsService.getSettings.mockResolvedValue({
        aiEnabled: false,
        aiModel: "claude-sonnet-5",
        anonymousPreviewEnabled: true,
        freeAuditCount: 2,
        platformsEnabled: { instagram: true, youtube: true, facebook: true, linkedin: true },
        reanalysisCooldownDays: 0,
        reanalysisFeeRupees: 99,
        analytics: { trackAuditCost: true, trackAverageScore: true, trackPlatformUsage: true, trackAuditHistory: true },
      });
      auditModel.countDocuments.mockResolvedValue(1); // one prior audit already

      await expect(service.runAudit("user-1", "influencer", "USER")).resolves.toBeDefined();

      auditModel.countDocuments.mockResolvedValue(2); // now at the limit
      await expect(service.runAudit("user-1", "influencer", "USER")).rejects.toMatchObject({ status: 402 });
    });

    const monthlySettings = (extra: any = {}) => ({
      aiEnabled: false,
      aiModel: "claude-sonnet-5",
      anonymousPreviewEnabled: true,
      freeAuditCount: 1,
      platformsEnabled: { instagram: true, youtube: true, facebook: true, linkedin: true },
      reanalysisCooldownDays: 30,
      reanalysisFeeRupees: 99,
      requireSyncBeforeReanalysis: true,
      analytics: { trackAuditCost: true, trackAverageScore: true, trackPlatformUsage: true, trackAuditHistory: true },
      ...extra,
    });
    const daysAgo = (d: number) => new Date(Date.now() - d * 24 * 60 * 60 * 1000);

    it("gives a free re-check again 30 days after the last free self-check (after a change)", async () => {
      settingsService.getSettings.mockResolvedValue(monthlySettings());
      auditModel.countDocuments.mockResolvedValue(3);
      // last free self-check 31 days ago; current audit has an old fingerprint
      auditModel.findOne.mockImplementation((query: any) =>
        q(query?.triggeredBy === "USER" ? { createdAt: daysAgo(31) } : { profileFingerprint: "old", userType: "Influencer", version: 3 }),
      );

      await expect(service.runAudit("user-1", "influencer", "USER")).resolves.toBeDefined();
      expect(auditModel.create.mock.calls[0][0].isPaid).toBe(false);
      expect(auditModel.create.mock.calls[0][0].profileFingerprint).toMatch(/^[0-9a-f]{32}$/);
    });

    it("asks for payment within 30 days, naming the next free date and the fee", async () => {
      settingsService.getSettings.mockResolvedValue(monthlySettings());
      auditModel.countDocuments.mockResolvedValue(1);
      auditModel.findOne.mockImplementation(() => q({ createdAt: daysAgo(5) }));

      await expect(service.runAudit("user-1", "influencer", "USER")).rejects.toMatchObject({ status: 402 });
      await service.runAudit("user-1", "influencer", "USER").catch((err: any) => {
        expect(err.getResponse().message).toContain("next free check is on");
        expect(err.getResponse().message).toContain("₹99");
      });
      expect(auditModel.create).not.toHaveBeenCalled();
    });

    it("refuses a free re-check when nothing changed since the last score", async () => {
      settingsService.getSettings.mockResolvedValue(monthlySettings());
      auditModel.countDocuments.mockResolvedValue(1);
      const { profileFingerprint } = require("./profile-fingerprint.util");
      const same = profileFingerprint({
        profile: await influencerModel.findById().lean(),
        completion: 80,
        flags: [],
        eligibility: { eligible: true, blockers: [] },
      });
      auditModel.findOne.mockImplementation((query: any) =>
        q(query?.triggeredBy === "USER" ? { createdAt: daysAgo(40) } : { profileFingerprint: same, userType: "Influencer" }),
      );

      await expect(service.runAudit("user-1", "influencer", "USER")).rejects.toThrow("Nothing has changed since your last score");
      expect(auditModel.create).not.toHaveBeenCalled();
    });

    it("createReanalysisOrder refuses to charge while the free check is due", async () => {
      settingsService.getSettings.mockResolvedValue(monthlySettings());
      auditModel.countDocuments.mockResolvedValue(1);
      auditModel.findOne.mockImplementation((query: any) =>
        q(query?.triggeredBy === "USER" ? { createdAt: daysAgo(31) } : { profileFingerprint: "", userType: "Influencer" }),
      );

      await expect(service.createReanalysisOrder("user-1", "influencer")).rejects.toThrow("Your free check is available");
      expect(razorpayService.createOrder).not.toHaveBeenCalled();
    });

    it("createReanalysisOrder allows a paid early re-check after a profile change, any day", async () => {
      settingsService.getSettings.mockResolvedValue(monthlySettings());
      auditModel.countDocuments.mockResolvedValue(1);
      auditModel.findOne.mockImplementation((query: any) =>
        q(query?.triggeredBy === "USER" ? { createdAt: daysAgo(1) } : { profileFingerprint: "before-edit", userType: "Influencer" }),
      );

      await expect(service.createReanalysisOrder("507f1f77bcf86cd799439011", "influencer")).resolves.toBeDefined();
      expect(razorpayService.createOrder).toHaveBeenCalledWith(9900, expect.any(Object));
    });

    it("createReanalysisOrder keeps earlier unpaid orders (a late payment must still complete) and creates a fresh order at the configured fee", async () => {
      auditModel.countDocuments.mockResolvedValue(1); // free check used; 0 days = no monthly free
      auditModel.findOne.mockReturnValue(q({ profileFingerprint: "", userType: "Influencer" }));
      const result = await service.createReanalysisOrder("507f1f77bcf86cd799439011", "influencer");

      expect(paymentModel.deleteMany).not.toHaveBeenCalled();
      expect(razorpayService.createOrder).toHaveBeenCalledWith(9900, expect.any(Object));
      expect(paymentModel.create).toHaveBeenCalledWith(
        expect.objectContaining({ purpose: "collab_score_reanalysis", orderId: "order_1" }),
      );
      expect(result).toEqual({ order: { orderId: "order_1", amount: 9900, currency: "INR", keyId: "key_1" } });
    });

    it("verifyReanalysisPayment rejects an invalid signature with no DB writes", async () => {
      razorpayService.verifySignature.mockReturnValue(false);

      await expect(
        service.verifyReanalysisPayment("user-1", "influencer", {
          orderId: "order_1",
          paymentId: "pay_1",
          signature: "bad",
        }),
      ).rejects.toThrow("Invalid payment signature");
      expect(paymentModel.findOne).not.toHaveBeenCalled();
    });

    it("verifyReanalysisPayment captures payment then runs a real audit with skipFreeGate", async () => {
      // The order is claimed once (pending → approved) with one guarded update.
      paymentModel.findOneAndUpdate = jest.fn(() => ({
        lean: jest.fn().mockResolvedValue({
          userId: "507f1f77bcf86cd799439011",
          userType: "Influencer",
          status: "approved",
          paymentStatus: "captured",
        }),
      }));
      auditModel.countDocuments.mockResolvedValue(1);
      auditModel.findOne.mockReturnValue({
        lean: jest.fn().mockResolvedValue({ userId: "507f1f77bcf86cd799439011", collaborationScore: 82 }),
      });

      const result = await service.verifyReanalysisPayment("507f1f77bcf86cd799439011", "influencer", {
        orderId: "order_1",
        paymentId: "pay_1",
        signature: "good",
      });

      const [filter, update] = paymentModel.findOneAndUpdate.mock.calls[0];
      expect(filter).toMatchObject({ orderId: "order_1", purpose: "collab_score_reanalysis", status: { $ne: "approved" } });
      expect(update.$set).toMatchObject({ paymentStatus: "captured", status: "approved", paymentId: "pay_1" });
      expect(transactionModel.updateMany).toHaveBeenCalled();
      expect(auditModel.create).toHaveBeenCalledWith(expect.objectContaining({ isPaid: true }));
      expect(result).toMatchObject({ userId: "507f1f77bcf86cd799439011" });
    });

    it("verifyReanalysisPayment is idempotent on a repeat call for an already-captured payment", async () => {
      // Already approved → the guarded claim matches nothing; no second audit runs.
      paymentModel.findOneAndUpdate = jest.fn(() => ({ lean: jest.fn().mockResolvedValue(null) }));
      paymentModel.findOne = jest.fn(() => ({
        lean: jest.fn().mockResolvedValue({ _id: "p1", status: "approved", reanalysisDeliveredAt: new Date() }),
      }));
      auditModel.create.mockClear();
      auditModel.findOne.mockReturnValue({
        lean: jest.fn().mockResolvedValue({ userId: "507f1f77bcf86cd799439011", collaborationScore: 82 }),
      });

      await service.verifyReanalysisPayment("507f1f77bcf86cd799439011", "influencer", {
        orderId: "order_1",
        paymentId: "pay_1",
        signature: "good",
      });

      expect(auditModel.create).not.toHaveBeenCalled();
    });
  });

  describe("paid re-analysis that failed after payment", () => {
    const paid = {
      _id: "p1",
      userId: "507f1f77bcf86cd799439011",
      userType: "Influencer",
      status: "approved",
      reanalysisDeliveredAt: null,
      gatewayVerifiedAt: new Date(),
    };

    it("a repeat verify (or the webhook) produces the audit and records it as delivered", async () => {
      paymentModel.findOne = jest.fn(() => ({ lean: jest.fn().mockResolvedValue(paid) }));
      paymentModel.findOneAndUpdate = jest
        .fn()
        .mockReturnValueOnce({ lean: jest.fn().mockResolvedValue(null) }) // already approved
        .mockResolvedValueOnce({ _id: "p1" }); // delivery lease
      await service.completeReanalysisOrder({ orderId: "order_1", paymentId: "pay_1" });
      expect(auditModel.create).toHaveBeenCalledWith(expect.objectContaining({ isPaid: true }));
      expect(paymentModel.updateOne).toHaveBeenCalledWith(
        { _id: "p1" },
        { $set: expect.objectContaining({ reanalysisDeliveredAt: expect.any(Date) }) },
      );
    });

    it("if the audit fails, the lease is released so it can be retried", async () => {
      paymentModel.findOne = jest.fn(() => ({ lean: jest.fn().mockResolvedValue(paid) }));
      paymentModel.findOneAndUpdate = jest
        .fn()
        .mockReturnValueOnce({ lean: jest.fn().mockResolvedValue(null) })
        .mockResolvedValueOnce({ _id: "p1" });
      auditModel.create.mockRejectedValueOnce(new Error("db down"));
      await expect(
        service.completeReanalysisOrder({ orderId: "order_1", paymentId: "pay_1" }),
      ).rejects.toThrow("db down");
      const release = paymentModel.updateOne.mock.calls.find((c: any[]) => c[1]?.$set?.reanalysisDeliveryStartedAt === null);
      expect(release).toBeTruthy();
    });
  });

  describe("runAudit — isPaid defaulting", () => {
    it("defaults isPaid to false for a normal (non-paid) run", async () => {
      auditModel.countDocuments.mockResolvedValue(0);

      await service.runAudit("507f1f77bcf86cd799439011", "influencer", "USER");

      expect(auditModel.create).toHaveBeenCalledWith(expect.objectContaining({ isPaid: false }));
    });
  });

  describe("runAudit — concurrent-request race protection", () => {
    it("translates a duplicate-key error (unique {userId, version} index) into a clear 400, not a raw Mongo error", async () => {
      auditModel.countDocuments.mockResolvedValue(0);
      const duplicateKeyError: any = new Error("E11000 duplicate key error collection");
      duplicateKeyError.code = 11000;
      auditModel.create.mockRejectedValueOnce(duplicateKeyError);

      await expect(
        service.runAudit("507f1f77bcf86cd799439011", "influencer", "USER"),
      ).rejects.toThrow("An audit is already being generated for this account. Please wait a moment and try again.");
    });

    it("re-throws any other, unrelated error unchanged", async () => {
      auditModel.countDocuments.mockResolvedValue(0);
      auditModel.create.mockRejectedValueOnce(new Error("some other db failure"));

      await expect(
        service.runAudit("507f1f77bcf86cd799439011", "influencer", "USER"),
      ).rejects.toThrow("some other db failure");
    });
  });

  describe("getAuditHistory", () => {
    const historyDocs = [
      { version: 2, collaborationScore: 82, campaignReadiness: "Campaign Ready", trendstarzRecommended: true, isPaid: true, createdAt: new Date("2026-07-26") },
      { version: 1, collaborationScore: 70, campaignReadiness: "Partially Ready", trendstarzRecommended: false, isPaid: false, createdAt: new Date("2026-06-15") },
    ];

    function mockFindChain(docs: any[]) {
      auditModel.find.mockReturnValue({
        sort: jest.fn().mockReturnValue({
          limit: jest.fn().mockReturnValue({
            select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(docs) }),
          }),
        }),
      });
    }

    it("includes isPaid per entry alongside the score delta", async () => {
      mockFindChain(historyDocs);

      const result = await service.getAuditHistory("507f1f77bcf86cd799439011", {
        userId: "507f1f77bcf86cd799439011",
        role: "influencer",
      });

      expect(result.history).toEqual([
        expect.objectContaining({ version: 2, isPaid: true, scoreDelta: 12 }),
        expect.objectContaining({ version: 1, isPaid: false, scoreDelta: null }),
      ]);
    });

    it("rejects a non-self, non-admin requester", async () => {
      mockFindChain(historyDocs);

      await expect(
        service.getAuditHistory("507f1f77bcf86cd799439011", { userId: "someone-else", role: "brand" }),
      ).rejects.toThrow("Not authorized to view this history");
    });
  });

  describe("getAuditVersion", () => {
    it("returns the full historical snapshot for self", async () => {
      auditModel.findOne.mockReturnValue({
        lean: jest.fn().mockResolvedValue({
          userId: "507f1f77bcf86cd799439011",
          version: 1,
          collaborationScore: 70,
          isPaid: false,
        }),
      });

      const result = await service.getAuditVersion("507f1f77bcf86cd799439011", 1, {
        userId: "507f1f77bcf86cd799439011",
        role: "influencer",
      });

      expect(auditModel.findOne).toHaveBeenCalledWith({ userId: "507f1f77bcf86cd799439011", version: 1 });
      expect(result).toMatchObject({ version: 1, collaborationScore: 70 });
    });

    it("rejects a non-self, non-admin requester", async () => {
      await expect(
        service.getAuditVersion("507f1f77bcf86cd799439011", 1, { userId: "someone-else", role: "brand" }),
      ).rejects.toThrow("Not authorized to view this audit");
    });

    it("404s when that version does not exist", async () => {
      auditModel.findOne.mockReturnValue({ lean: jest.fn().mockResolvedValue(null) });

      await expect(
        service.getAuditVersion("507f1f77bcf86cd799439011", 99, {
          userId: "507f1f77bcf86cd799439011",
          role: "influencer",
        }),
      ).rejects.toThrow("No audit found for that version");
    });
  });

  describe("getPlatformFlags — public, no auth required", () => {
    it("returns only platformsEnabled, metaConfigured, scoreWeights and badge thresholds, nothing else from settings", async () => {
      const scoreWeights = { profileCompletion: 15, contentQuality: 25, postingConsistency: 20, professionalBranding: 20, campaignReadiness: 20 };
      settingsService.getSettings.mockResolvedValue({
        platformsEnabled: { instagram: false, youtube: true, facebook: true, linkedin: false },
        scoreWeights,
        thresholds: {
          trendstarzRecommendedMinScore: 80,
          campaignReadyMinScore: 70,
          partiallyReadyMinScore: 40,
          aiMinConfidence: 0.5, // any other threshold must not leak
        },
        aiModel: "claude-sonnet-5", // must never leak through this endpoint
        reanalysisFeeRupees: 49,
      });

      const result = await service.getPlatformFlags();

      expect(result).toEqual({
        platformsEnabled: { instagram: false, youtube: true, facebook: true, linkedin: false },
        connectAvailable: { instagram: expect.any(Boolean), facebook: expect.any(Boolean) },
        metaConfigured: expect.any(Boolean),
        scoreWeights,
        scoreThresholds: { trendstarzRecommendedMinScore: 80, campaignReadyMinScore: 70, partiallyReadyMinScore: 40 },
        aiInUse: expect.any(Boolean),
      });
      expect(result).not.toHaveProperty("aiModel");
      expect(result).not.toHaveProperty("reanalysisFeeRupees");
    });
  });

  describe("getAuditForUser — brand-safe filtering", () => {
    const fullAudit = {
      userId: "user-1",
      userType: "Influencer",
      collaborationScore: 82,
      campaignReadiness: "Campaign Ready",
      trendstarzRecommended: true,
      pricingSuggestion: { reelPrice: 1500 },
      categoryMatch: ["Fashion"],
      portfolioScore: null,
      createdAt: new Date(),
      aiAnalysis: { visualBrandingNotes: "secret sauce" },
      profileCompletenessScore: 90,
      platformsCollected: [{ raw: { secretApiData: true } }],
      aiInputTokens: 1234,
    };

    let target: any;
    beforeEach(() => {
      auditModel.findOne.mockReturnValue(q(fullAudit));
      target = { status: "accepted" }; // a live, public creator
      jest.spyOn(service as any, "profileForVisibility").mockImplementation(async () => target);
    });

    it("a Private, pending or missing creator's score is 'not found' to others — never to the owner or admins", async () => {
      for (const profile of [{ status: "accepted", profileVisibility: "PRIVATE" }, { status: "pending" }, null]) {
        target = profile;
        await expect(service.getAuditForUser("user-1", { userId: "brand-1", role: "brand" })).rejects.toThrow("No TrendScore audit found");
        await expect(service.getAuditForUser("user-1", { userId: "user-1", role: "influencer" })).resolves.toMatchObject({ collaborationScore: 82 });
        await expect(service.getAuditForUser("user-1", { userId: "admin-1", role: "admin" })).resolves.toMatchObject({ collaborationScore: 82 });
      }
    });

    it("returns full detail to the profile owner", async () => {
      const result = await service.getAuditForUser("user-1", { userId: "user-1", role: "influencer" });
      expect(result).toEqual({
        ...fullAudit,
        canReanalyze: true,
        reanalysisAvailableAt: null,
        reanalysisFree: true,
        nextFreeCheckAt: null,
        reanalysisFeeRupees: 99,
        hasChanges: true, // saved before fingerprints: counts as changed
        profileChanged: true,
        platformChanges: false,
        platformSources: [],
      });
    });

    it("returns full detail to admins", async () => {
      const result = await service.getAuditForUser("user-1", { userId: "admin-1", role: "admin" });
      expect(result).toEqual({
        ...fullAudit,
        canReanalyze: true,
        reanalysisAvailableAt: null,
        reanalysisFree: true,
        nextFreeCheckAt: null,
        reanalysisFeeRupees: 99,
        hasChanges: true, // saved before fingerprints: counts as changed
        profileChanged: true,
        platformChanges: false,
        platformSources: [],
      });
    });

    it("strips AI analysis, raw platform data, and sub-scores from a brand-role caller", async () => {
      const result: any = await service.getAuditForUser("user-1", { userId: "brand-1", role: "brand" });
      expect(result.aiAnalysis).toBeUndefined();
      expect(result.platformsCollected).toBeUndefined();
      expect(result.aiInputTokens).toBeUndefined();
      expect(result.profileCompletenessScore).toBeUndefined();
      expect(result.collaborationScore).toBe(82);
      expect(result.campaignReadiness).toBe("Campaign Ready");
      expect(result.trendstarzRecommended).toBe(true);
      // Suggested pricing is creator-only guidance — never shown to brands.
      expect(result.pricingSuggestion).toBeUndefined();
      expect(result.categoryMatch).toEqual(["Fashion"]);
    });

    it("tells brands where figures came from, marking admin-verified accounts", async () => {
      const id = "64b000000000000000000001";
      auditModel.findOne.mockReturnValue(
        q({
          ...fullAudit,
          userId: id,
          platformsCollected: [
            { platform: "YouTube", method: "API", handle: "UC1", followers: 25000, collectedAt: new Date(), confidence: 95, raw: { x: 1 } },
            { platform: "LinkedIn", method: "SELF_REPORTED", handle: "a", collectedAt: new Date(), confidence: 35 },
          ],
        }),
      );
      influencerModel.findById.mockReturnValue(
        q({ _id: id, socialMedia: [{ platform: "youtube", handle: "UC1", socialAccountId: "sa-yt" }, { platform: "LinkedIn", handle: "a", socialAccountId: "sa-li" }] }),
      );
      socialVerification.statusesForProfiles.mockResolvedValue(new Map([[id, new Map([["sa-yt", { ownership: "verified" }], ["sa-li", { ownership: "pending" }]])]]));
      const result: any = await service.getAuditForUser(id, { userId: "brand-1", role: "brand" });
      expect(result.platformsCollected).toBeUndefined();
      expect(result.platformSources).toEqual([
        expect.objectContaining({ platform: "YouTube", source: "public", followers: 25000, ownershipVerified: true }),
        expect.objectContaining({ platform: "LinkedIn", source: "self_reported", followers: null, ownershipVerified: false }),
      ]);
    });

    it("shows brands 'Verified via login' from the live connection, with the newest follower count", async () => {
      const id = "64b000000000000000000003";
      const connectedAt = new Date("2026-12-28T08:00:00Z");
      const weeklyAt = new Date("2026-12-29T16:30:00Z");
      auditModel.findOne.mockReturnValue(
        q({ ...fullAudit, userId: id, platformsCollected: [{ platform: "Facebook", method: "API", handle: "", collectedAt: new Date("2026-12-27T00:00:00Z") }] }),
      );
      connectionModel.find.mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue([
            { platform: "facebook", followersCount: 448, connectedAt },
            { platform: "instagram", followersCount: 985, connectedAt },
          ]),
        }),
      });
      // A weekly refresh after connecting wins; one from before it is ignored.
      creatorInsights.latestMetaFollowers.mockResolvedValue(new Map([
        ["instagram", { followers: 1010, checkedAt: weeklyAt }],
        ["facebook", { followers: 400, checkedAt: new Date("2026-12-20T00:00:00Z") }],
      ]));
      const result: any = await service.getAuditForUser(id, { userId: "brand-1", role: "brand" });
      expect(connectionModel.find).toHaveBeenCalledWith({ userId: id, revokedAt: null });
      expect(result.platformSources).toEqual([
        { platform: "Facebook", source: "connected", followers: 448, checkedAt: connectedAt, ownershipVerified: true },
        { platform: "Instagram", source: "connected", followers: 1010, checkedAt: weeklyAt, ownershipVerified: true },
      ]);
    });

    it("still answers when the ownership lookup fails", async () => {
      const id = "64b000000000000000000002";
      auditModel.findOne.mockReturnValue(q({ ...fullAudit, userId: id, platformsCollected: [] }));
      socialVerification.statusesForProfiles.mockRejectedValue(new Error("db down"));
      const result: any = await service.getAuditForUser(id, { userId: "brand-1", role: "brand" });
      expect(result.collaborationScore).toBe(82);
      expect(result.platformSources).toEqual([]);
    });

    describe("getPublicAudit — visitors who aren't logged in", () => {
      const id = "64b000000000000000000009";

      it("gives guests only the brand-safe score and labels", async () => {
        auditModel.findOne.mockReturnValue(q({ ...fullAudit, userId: id, platformsCollected: [] }));
        const result: any = await service.getPublicAudit(id);
        expect(auditModel.findOne).toHaveBeenCalledWith({ userId: id, isCurrent: true });
        expect(result.collaborationScore).toBe(82);
        expect(result.platformSources).toEqual([]);
        for (const hidden of ["aiAnalysis", "platformsCollected", "pricingSuggestion", "profileCompletenessScore", "aiInputTokens"]) {
          expect(result[hidden]).toBeUndefined();
        }
      });

      it("is 'not found' for profiles a guest can't open, and for bad ids", async () => {
        for (const profile of [{ status: "accepted", profileVisibility: "PRIVATE" }, { status: "pending" }, { status: "accepted", isDeleted: true }, null]) {
          target = profile;
          await expect(service.getPublicAudit(id)).rejects.toThrow("No TrendScore audit found");
        }
        await expect(service.getPublicAudit("not-an-id")).rejects.toThrow("No TrendScore audit found");
      });
    });
  });

  describe("previewFromYoutubeUrl — anonymous, pre-registration teaser", () => {
    it("throws when no URL is given", async () => {
      await expect(service.previewFromYoutubeUrl("")).rejects.toThrow(
        "A YouTube channel URL is required",
      );
    });

    it("throws when the collector can't find a public channel", async () => {
      youtubeCollector.collect.mockResolvedValue(null);
      await expect(service.previewFromYoutubeUrl("https://youtube.com/@nope")).rejects.toThrow(
        "Could not find a public YouTube channel",
      );
    });

    it("respects the anonymousPreviewEnabled kill switch — never calls the collector when off", async () => {
      settingsService.getSettings.mockResolvedValue({
        aiEnabled: false,
        aiModel: "claude-sonnet-5",
        anonymousPreviewEnabled: false,
        freeAuditCount: 1,
        platformsEnabled: { instagram: true, youtube: true, facebook: true, linkedin: true },
        reanalysisCooldownDays: 0,
        reanalysisFeeRupees: 99,
        analytics: { trackAuditCost: true, trackAverageScore: true, trackPlatformUsage: true, trackAuditHistory: true },
      });

      await expect(service.previewFromYoutubeUrl("https://youtube.com/@test")).rejects.toThrow(
        "currently unavailable",
      );
      expect(youtubeCollector.collect).not.toHaveBeenCalled();
    });

    it("never touches the audit collection — nothing persisted for anonymous lookups", async () => {
      youtubeCollector.collect.mockResolvedValue({
        platform: "YouTube",
        method: "API",
        handle: "test",
        followersOrSubscribers: 1000,
        recentPosts: [],
        collectedAt: new Date(),
        raw: {},
        confidence: 55,
        confidenceReason: "Public channel found, but very few recent uploads to analyze.",
      });

      const result = await service.previewFromYoutubeUrl("https://youtube.com/@test");

      expect(auditModel.create).not.toHaveBeenCalled();
      expect(result.platform).toBe("YouTube");
      expect(result.handle).toBe("test");
      expect(result.confidence).toBe(55);
      expect(typeof result.previewScore).toBe("number");
    });
  });

  describe("adminList — analytics.trackAuditCost gating", () => {
    beforeEach(() => {
      auditModel.find.mockReturnValue({
        sort: jest.fn().mockReturnThis(),
        skip: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        lean: jest.fn().mockResolvedValue([]),
      });
      auditModel.countDocuments.mockResolvedValue(0);
      auditModel.aggregate.mockResolvedValue([
        {
          totalAiCostUsd: 12.5,
          totalAiInputTokens: 100,
          totalAiOutputTokens: 50,
          aiAuditCount: 3,
          avgScore: 70,
          recommendedCount: 1,
          audits: 5,
          aiCalls: 3,
          estimatedCostUsd: 12.5,
          successCount: 5,
          failureCount: 0,
        },
      ]);
    });

    it("nulls out cost fields when trackAuditCost is off", async () => {
      settingsService.getSettings.mockResolvedValue({
        aiEnabled: false,
        aiModel: "claude-sonnet-5",
        anonymousPreviewEnabled: true,
        freeAuditCount: 1,
        platformsEnabled: { instagram: true, youtube: true, facebook: true, linkedin: true },
        reanalysisCooldownDays: 0,
        reanalysisFeeRupees: 99,
        analytics: { trackAuditCost: false, trackAverageScore: true, trackPlatformUsage: true, trackAuditHistory: true },
      });

      const result = await service.adminList({ role: "admin" }, { summary: "true" });

      expect(result.summary.totalAiCostUsd).toBeNull();
      expect(result.todaySummary.estimatedCostUsd).toBeNull();
      expect(result.todaySummary.averageCostUsd).toBeNull();
      expect(result.summary.avgScore).toBe(70); // unaffected — only cost fields are gated
    });

    it("keeps cost fields populated when trackAuditCost is on", async () => {
      const result = await service.adminList({ role: "admin" }, { summary: "true" });

      expect(result.summary.totalAiCostUsd).toBe(12.5);
      expect(result.todaySummary.estimatedCostUsd).toBe(12.5);
    });
  });

  describe("adminList — today's per-platform breakdown", () => {
    beforeEach(() => {
      auditModel.find.mockReturnValue({
        sort: jest.fn().mockReturnThis(),
        skip: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        lean: jest.fn().mockResolvedValue([]),
      });
      auditModel.countDocuments.mockResolvedValue(0);
      settingsService.getSettings.mockResolvedValue({
        analytics: { trackAuditCost: true, trackAverageScore: true, trackPlatformUsage: true, trackAuditHistory: true },
      });
    });

    it("groups today's collected platforms with counts, most-collected first", async () => {
      auditModel.aggregate
        .mockResolvedValueOnce([{ totalAiCostUsd: 0, aiAuditCount: 0, avgScore: 0, recommendedCount: 0 }]) // summaryAgg
        .mockResolvedValueOnce([{ audits: 3, aiCalls: 0, estimatedCostUsd: 0, successCount: 3, failureCount: 0 }]) // todayAgg
        .mockResolvedValueOnce([
          { _id: "YouTube", count: 3, aiCount: 2, paidCount: 1 },
          { _id: "Instagram", count: 2, aiCount: 0, paidCount: 0 },
        ]); // platformAgg

      const result = await service.adminList({ role: "admin" }, { summary: "true" });

      expect(result.todaySummary.platformBreakdown).toEqual([
        { platform: "YouTube", count: 3, aiCount: 2, paidCount: 1 },
        { platform: "Instagram", count: 2, aiCount: 0, paidCount: 0 },
      ]);
    });

    it("is an empty array on a day with no audits at all", async () => {
      auditModel.aggregate
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]);

      const result = await service.adminList({ role: "admin" }, { summary: "true" });

      expect(result.todaySummary.platformBreakdown).toEqual([]);
    });
  });

  describe("getReanalysisPayments — admin-only per-user payment list", () => {
    it("rejects a non-admin caller", async () => {
      await expect(
        service.getReanalysisPayments("507f1f77bcf86cd799439011", { role: "influencer" }),
      ).rejects.toThrow("Admin access required");
    });

    it("only queries collab_score_reanalysis payments for that user, converting paise to rupees", async () => {
      const selectMock = jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue([
          { amount: 4900, gatewayProvider: "razorpay", paymentStatus: "captured", status: "approved", createdAt: new Date(), archivedAt: null },
        ]),
      });
      paymentModel.find.mockReturnValue({ sort: jest.fn().mockReturnValue({ select: selectMock }) });

      const result = await service.getReanalysisPayments("507f1f77bcf86cd799439011", { role: "admin" });

      expect(paymentModel.find).toHaveBeenCalledWith(
        expect.objectContaining({ purpose: "collab_score_reanalysis" }),
      );
      expect(result.payments[0]).toMatchObject({
        amountRupees: 49,
        paymentStatus: "captured",
        archived: false,
      });
    });
  });

  describe("Meta OAuth connect/disconnect/connections", () => {
    it("getConnectAuthorizationUrl rejects an unsupported platform", () => {
      expect(() => service.getConnectAuthorizationUrl("user-1", "influencer", "linkedin" as any)).toThrow(
        "Unsupported platform",
      );
    });

    it("getConnectAuthorizationUrl signs a state and asks MetaOAuthService for the URL with the right scopes", () => {
      const result = service.getConnectAuthorizationUrl("507f1f77bcf86cd799439011", "influencer", "instagram");

      expect(result.authorizationUrl).toBe("https://facebook.com/dialog/oauth?...");
      expect(metaOAuthService.getAuthorizationUrl).toHaveBeenCalledWith(
        "instagram",
        expect.any(String),
        ["instagram_basic", "pages_show_list", "pages_read_engagement", "instagram_manage_insights"],
      );
    });

    it("handleOAuthCallback rejects an invalid/expired state with no side effects", async () => {
      await expect(service.handleOAuthCallback("code", "not-a-real-jwt")).rejects.toThrow(
        "Invalid or expired connect request",
      );
      expect(metaOAuthService.exchangeCodeForToken).not.toHaveBeenCalled();
    });

    it("handleOAuthCallback refuses a login token passed as the state", async () => {
      const jwt = require("jsonwebtoken");
      const { getJwtSecret } = require("../auth/jwt-secret");
      const loginToken = jwt.sign(
        { userId: "507f1f77bcf86cd799439011", email: "a@x.in", role: "influencer" },
        getJwtSecret(),
        { expiresIn: "90d" },
      );
      await expect(service.handleOAuthCallback("code", loginToken)).rejects.toThrow(
        "Invalid or expired connect request",
      );
    });

    it("handleOAuthCallback exchanges tokens, reads the account, and upserts the connection", async () => {
      const jwt = require("jsonwebtoken");
      const { getJwtSecret } = require("../auth/jwt-secret");
      const signedState = jwt.sign(
        { userId: "507f1f77bcf86cd799439011", role: "influencer", platform: "instagram", purpose: "meta_connect_state" },
        getJwtSecret(),
        { expiresIn: "10m" },
      );

      const redirectUrl = await service.handleOAuthCallback("auth-code", signedState);

      expect(metaOAuthService.exchangeCodeForToken).toHaveBeenCalledWith("instagram", "auth-code");
      expect(metaOAuthService.exchangeForLongLivedToken).toHaveBeenCalledWith("instagram", "short");
      expect(connectionModel.findOneAndUpdate).toHaveBeenCalledWith(
        { userId: "507f1f77bcf86cd799439011", platform: "instagram" },
        expect.objectContaining({
          $set: expect.objectContaining({
            accessToken: "long",
            metaUserId: "55",
            facebookPageId: null,
            instagramBusinessAccountId: "ig-1",
            handle: "creator_handle",
            followersCount: 1000,
          }),
        }),
        { upsert: true },
      );
      expect(metaOAuthService.fetchInstagramAccounts).toHaveBeenCalledWith("long");
      expect(redirectUrl).toContain("/dashboard/trendstarz-score?connected=instagram");
    });

    it("handleOAuthCallback populates handle/followersCount from the Page itself for facebook connects", async () => {
      metaOAuthService.fetchFacebookPages.mockResolvedValue([
        { id: "page-1", name: "Creator Page", followersCount: 250 },
      ]);
      const jwt = require("jsonwebtoken");
      const { getJwtSecret } = require("../auth/jwt-secret");
      const signedState = jwt.sign(
        { userId: "507f1f77bcf86cd799439011", role: "influencer", platform: "facebook", purpose: "meta_connect_state" },
        getJwtSecret(),
        { expiresIn: "10m" },
      );

      await service.handleOAuthCallback("auth-code", signedState);

      expect(connectionModel.findOneAndUpdate).toHaveBeenCalledWith(
        { userId: "507f1f77bcf86cd799439011", platform: "facebook" },
        expect.objectContaining({
          $set: expect.objectContaining({
            handle: "Creator Page",
            followersCount: 250,
          }),
        }),
        { upsert: true },
      );
      expect(metaOAuthService.fetchInstagramAccounts).not.toHaveBeenCalled();
      // Not on the profile: added there (Page username, else its id), only if still missing.
      expect(influencerModel.updateOne).toHaveBeenCalledWith(
        { _id: "507f1f77bcf86cd799439011", "socialMedia.platform": { $not: expect.any(RegExp) } },
        {
          $push: {
            socialMedia: expect.objectContaining({ platform: "Facebook", platformKey: "facebook", handle: "page-1", followersCount: 250 }),
            socialMediaEditLog: expect.objectContaining({ platform: "Facebook", newHandle: "page-1", changedBy: "system:meta-connect" }),
          },
        },
      );
    });

    it("handleOAuthCallback only updates the follower count of a platform the profile already lists", async () => {
      influencerModel.findById.mockReturnValue({
        lean: jest.fn().mockResolvedValue({ ...fakeProfile, socialMedia: [{ platform: "Facebook", handle: "page-1" }] }),
      });
      metaOAuthService.fetchFacebookPages.mockResolvedValue([{ id: "page-1", name: "Creator Page", followersCount: 250 }]);
      const jwt = require("jsonwebtoken");
      const { getJwtSecret } = require("../auth/jwt-secret");
      const signedState = jwt.sign(
        { userId: "507f1f77bcf86cd799439011", role: "influencer", platform: "facebook", purpose: "meta_connect_state" },
        getJwtSecret(),
        { expiresIn: "10m" },
      );
      await service.handleOAuthCallback("auth-code", signedState);
      // No new entry, and nothing on the entry changes except its verified follower count.
      expect(influencerModel.updateOne).toHaveBeenCalledTimes(1);
      expect(influencerModel.updateOne).toHaveBeenCalledWith(
        { _id: "507f1f77bcf86cd799439011", "socialMedia.platform": expect.any(RegExp) },
        { $set: { "socialMedia.$.followersCount": 250 } },
      );
    });


    it("handleOAuthCallback fires one free SYSTEM_CONNECT rescore on a brand-new connection", async () => {
      connectionModel.findOne.mockReturnValue({
        select: jest.fn().mockResolvedValue(null),
        lean: jest.fn().mockResolvedValue(null), // no existing connection — first-time connect
      });
      const runAuditSpy = jest.spyOn(service, "runAudit").mockResolvedValue({} as any);
      const jwt = require("jsonwebtoken");
      const { getJwtSecret } = require("../auth/jwt-secret");
      const signedState = jwt.sign(
        { userId: "507f1f77bcf86cd799439011", role: "influencer", platform: "instagram", purpose: "meta_connect_state" },
        getJwtSecret(),
        { expiresIn: "10m" },
      );

      await service.handleOAuthCallback("auth-code", signedState);

      expect(runAuditSpy).toHaveBeenCalledWith(
        "507f1f77bcf86cd799439011",
        "influencer",
        "SYSTEM_CONNECT",
        { isPaid: false, connectPlatform: "instagram" },
      );
      expect(auditModel.exists).toHaveBeenCalledWith({
        userId: "507f1f77bcf86cd799439011",
        triggeredBy: "SYSTEM_CONNECT",
        connectPlatform: "instagram",
      });
    });

    it("handleOAuthCallback gives no second free score when the platform was connected before (disconnect then connect)", async () => {
      connectionModel.findOne.mockReturnValue({
        select: jest.fn().mockResolvedValue(null),
        lean: jest.fn().mockResolvedValue(null), // connection deleted by an earlier disconnect
      });
      auditModel.exists.mockResolvedValue({ _id: "audit-1" }); // free connect score already given
      const runAuditSpy = jest.spyOn(service, "runAudit").mockResolvedValue({} as any);
      const jwt = require("jsonwebtoken");
      const { getJwtSecret } = require("../auth/jwt-secret");
      const signedState = jwt.sign(
        { userId: "507f1f77bcf86cd799439011", role: "influencer", platform: "instagram", purpose: "meta_connect_state" },
        getJwtSecret(),
        { expiresIn: "10m" },
      );

      const redirectUrl = await service.handleOAuthCallback("auth-code", signedState);

      expect(runAuditSpy).not.toHaveBeenCalled();
      expect(connectionModel.findOneAndUpdate).toHaveBeenCalled(); // still connected
      expect(redirectUrl).toContain("?connected=instagram");
    });

    it("getFreeConnectScore says which platforms still give a free score", async () => {
      auditModel.exists.mockImplementation(async (q: any) => (q.connectPlatform === "instagram" ? { _id: "a" } : null));
      await expect(service.getFreeConnectScore("507f1f77bcf86cd799439011")).resolves.toEqual({
        instagram: false,
        facebook: true,
      });
    });

    it("handleOAuthCallback does not rescore on a reconnect of an already-connected platform", async () => {
      connectionModel.findOne.mockReturnValue({
        select: jest.fn().mockResolvedValue({ _id: "conn-1" }),
        lean: jest.fn().mockResolvedValue({ _id: "conn-1" }), // already connected
      });
      const runAuditSpy = jest.spyOn(service, "runAudit").mockResolvedValue({} as any);
      const jwt = require("jsonwebtoken");
      const { getJwtSecret } = require("../auth/jwt-secret");
      const signedState = jwt.sign(
        { userId: "507f1f77bcf86cd799439011", role: "influencer", platform: "instagram", purpose: "meta_connect_state" },
        getJwtSecret(),
        { expiresIn: "10m" },
      );

      await service.handleOAuthCallback("auth-code", signedState);

      expect(runAuditSpy).not.toHaveBeenCalled();
    });

    it("handleOAuthCallback saves nothing when Meta fails or returns no account", async () => {
      const jwt = require("jsonwebtoken");
      const { getJwtSecret } = require("../auth/jwt-secret");
      const state = jwt.sign(
        { userId: "507f1f77bcf86cd799439011", role: "influencer", platform: "instagram", purpose: "meta_connect_state" },
        getJwtSecret(),
      );
      metaOAuthService.fetchInstagramAccounts.mockResolvedValueOnce([]);
      await expect(service.handleOAuthCallback("c", state)).rejects.toMatchObject({ code: "no_instagram" });
      metaOAuthService.fetchInstagramAccounts.mockRejectedValue(new Error("Meta down"));
      await expect(service.handleOAuthCallback("c", state)).rejects.toThrow("Meta down");
      expect(connectionModel.findOneAndUpdate).not.toHaveBeenCalled();
      expect(service.connectErrorUrl(state, "no_page")).toContain("/dashboard/trendstarz-score?connectError=no_page");
      expect(service.connectErrorUrl("junk", "failed")).toMatch(/\/\?connectError=failed$/);
      expect(service.connectErrorUrl(state, "account_mismatch", { found: ["dear chef"], expected: "dearchef" })).toContain(
        "?connectError=account_mismatch&found=dear+chef&expected=dearchef",
      );
    });

    it.each([true, false])("disconnect removes what we read and the connection, and says if Meta removed us (%s)", async (removed) => {
      const db = { deleteMany: jest.fn(), updateOne: jest.fn(), updateMany: jest.fn() };
      connectionModel.db = { collection: jest.fn().mockReturnValue(db) };
      connectionModel.findOne.mockReturnValue({
        select: jest.fn().mockResolvedValue({ _id: "conn-1", accessToken: "token-abc" }),
      });
      metaOAuthService.revokePermissions.mockResolvedValue(removed);
      const result = await service.disconnectPlatform("507f1f77bcf86cd799439011", "instagram");
      expect(metaOAuthService.revokePermissions).toHaveBeenCalledWith("instagram", "token-abc");
      expect(db.deleteMany).toHaveBeenCalledTimes(3);
      expect(connectionModel.deleteOne).toHaveBeenCalledWith({ _id: "conn-1" });
      expect(result).toEqual({ success: true, metaAccessRemoved: removed });
    });

    it("disconnecting Facebook keeps the Meta login while Instagram, which needs it, stays connected", async () => {
      const db = { deleteMany: jest.fn(), updateOne: jest.fn(), updateMany: jest.fn() };
      connectionModel.db = { collection: jest.fn().mockReturnValue(db) };
      connectionModel.findOne.mockReturnValue({
        select: jest.fn().mockResolvedValue({ _id: "conn-2", accessToken: "token-fb" }),
      });
      connectionModel.exists.mockResolvedValue({ _id: "conn-ig" });
      const result = await service.disconnectPlatform("507f1f77bcf86cd799439011", "facebook");
      expect(metaOAuthService.revokePermissions).not.toHaveBeenCalled();
      expect(connectionModel.deleteOne).toHaveBeenCalledWith({ _id: "conn-2" });
      expect(result).toEqual({ success: true, metaAccessRemoved: false });
    });

    it("disconnectPlatform is a no-op (still succeeds) when no connection exists", async () => {
      connectionModel.findOne.mockReturnValue({ select: jest.fn().mockResolvedValue(null) });

      const result = await service.disconnectPlatform("507f1f77bcf86cd799439011", "facebook");

      expect(metaOAuthService.revokePermissions).not.toHaveBeenCalled();
      expect(result).toEqual({ success: true });
    });

    it("getConnections reports connection details only for non-revoked platforms", async () => {
      const connectedAt = new Date();
      connectionModel.find.mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest
            .fn()
            .mockResolvedValue([
              { platform: "instagram", handle: "creator_handle", followersCount: 1000, connectedAt },
            ]),
        }),
      });

      const result = await service.getConnections("507f1f77bcf86cd799439011");

      expect(result).toEqual({
        instagram: { handle: "creator_handle", followersCount: 1000, connectedAt },
        facebook: null,
      });
    });
  });

  describe("syncLatestProfile — free comparison step, never scores/charges/persists an audit", () => {
    const collectedYoutube = {
      platform: "YouTube",
      method: "API",
      handle: "test",
      followersOrSubscribers: 1000,
      recentPosts: [],
      collectedAt: new Date(),
      raw: {},
      confidence: 90,
      confidenceReason: "",
    };

    beforeEach(() => {
      // A current audit must exist for Sync to run against.
      auditModel.findOne.mockReturnValue({
        select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue({ _id: "audit-1" }) }),
        lean: jest.fn().mockResolvedValue({ _id: "audit-1" }),
      });
      youtubeCollector.collect.mockResolvedValue(collectedYoutube);
    });

    it("rejects when sync is disabled in settings", async () => {
      settingsService.getSettings.mockResolvedValue({
        platformsEnabled: { instagram: true, youtube: true, facebook: true, linkedin: true },
        syncEnabled: false,
        allowManualSync: true,
        syncCooldownMinutes: 0,
      });

      await expect(service.syncLatestProfile("user-1", "influencer")).rejects.toThrow(
        "Manual sync is currently unavailable",
      );
    });

    it("requires an existing audit to compare against", async () => {
      settingsService.getSettings.mockResolvedValue({
        platformsEnabled: { instagram: true, youtube: true, facebook: true, linkedin: true },
        syncEnabled: true,
        allowManualSync: true,
        syncCooldownMinutes: 0,
      });
      auditModel.findOne.mockReturnValue({
        select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(null) }),
        lean: jest.fn().mockResolvedValue(null),
      });

      await expect(service.syncLatestProfile("user-1", "influencer")).rejects.toThrow(
        "Generate your free TrendScore first.",
      );
    });

    it("reports hasChanges:false when no baseline has been recorded yet (backward compatibility)", async () => {
      settingsService.getSettings.mockResolvedValue({
        platformsEnabled: { instagram: true, youtube: true, facebook: true, linkedin: true },
        syncEnabled: true,
        allowManualSync: true,
        syncCooldownMinutes: 0,
      });
      syncStatusModel.findOne.mockReturnValue({ lean: jest.fn().mockResolvedValue(null) });

      const result = await service.syncLatestProfile("user-1", "influencer");

      expect(result.hasChanges).toBe(false);
      expect(syncStatusModel.updateOne).toHaveBeenCalledWith(
        { userId: "user-1" },
        expect.objectContaining({
          $set: expect.objectContaining({ "platforms.YouTube.hasChanges": false }),
        }),
        { upsert: true },
      );
    });

    it("reports hasChanges:true when the fresh snapshot differs from the last-audit baseline", async () => {
      settingsService.getSettings.mockResolvedValue({
        platformsEnabled: { instagram: true, youtube: true, facebook: true, linkedin: true },
        syncEnabled: true,
        allowManualSync: true,
        syncCooldownMinutes: 0,
      });
      syncStatusModel.findOne.mockReturnValue({
        lean: jest.fn().mockResolvedValue({ platforms: { YouTube: { lastAuditHash: "stale-hash" } } }),
      });

      const result = await service.syncLatestProfile("user-1", "influencer");

      expect(result.hasChanges).toBe(true);
      const platformResult = result.platforms.find((p) => p.platform === "YouTube");
      expect(platformResult?.hasChanges).toBe(true);
    });

    it("reports hasChanges:false when the fresh snapshot matches the last-audit baseline exactly", async () => {
      const { buildSyncSnapshot, hashSnapshot } = require("./collaboration-score-sync.util");
      const matchingHash = hashSnapshot(buildSyncSnapshot(collectedYoutube as any));
      settingsService.getSettings.mockResolvedValue({
        platformsEnabled: { instagram: true, youtube: true, facebook: true, linkedin: true },
        syncEnabled: true,
        allowManualSync: true,
        syncCooldownMinutes: 0,
      });
      syncStatusModel.findOne.mockReturnValue({
        lean: jest.fn().mockResolvedValue({ platforms: { YouTube: { lastAuditHash: matchingHash } } }),
      });

      const result = await service.syncLatestProfile("user-1", "influencer");

      expect(result.hasChanges).toBe(false);
    });

    it("never touches auditModel.create, aiService, or payment/transaction models", async () => {
      settingsService.getSettings.mockResolvedValue({
        platformsEnabled: { instagram: true, youtube: true, facebook: true, linkedin: true },
        syncEnabled: true,
        allowManualSync: true,
        syncCooldownMinutes: 0,
      });

      await service.syncLatestProfile("user-1", "influencer");

      expect(auditModel.create).not.toHaveBeenCalled();
      expect(aiService.analyzeContentSync).not.toHaveBeenCalled();
      expect(paymentModel.create).not.toHaveBeenCalled();
      expect(transactionModel.create).not.toHaveBeenCalled();
    });
  });

  describe("runAudit — recordSyncBaseline", () => {
    it("resets the sync baseline (hasChanges:false, fresh lastAuditHash) after every successful audit", async () => {
      youtubeCollector.collect.mockResolvedValue({
        platform: "YouTube",
        method: "API",
        handle: "test",
        followersOrSubscribers: 1000,
        recentPosts: [],
        collectedAt: new Date(),
        raw: {},
        confidence: 90,
        confidenceReason: "",
      });

      await service.runAudit("user-1", "influencer", "USER");

      expect(syncStatusModel.updateOne).toHaveBeenCalledWith(
        { userId: "user-1" },
        expect.objectContaining({
          $set: expect.objectContaining({
            "platforms.YouTube.hasChanges": false,
            "platforms.YouTube.lastAuditHash": expect.any(String),
          }),
        }),
        { upsert: true },
      );
    });

    it("does nothing when no platforms were collected", async () => {
      await service.runAudit("user-1", "influencer", "USER"); // youtubeCollector.collect resolves null by default

      expect(syncStatusModel.updateOne).not.toHaveBeenCalled();
    });
  });

  describe("createReanalysisOrder — requireSyncBeforeReanalysis gate", () => {
    it("rejects when no changes have been detected since the last audit", async () => {
      settingsService.getSettings.mockResolvedValue({
        aiEnabled: false,
        aiModel: "claude-sonnet-5",
        anonymousPreviewEnabled: true,
        freeAuditCount: 1,
        platformsEnabled: { instagram: true, youtube: true, facebook: true, linkedin: true },
        reanalysisCooldownDays: 0,
        reanalysisFeeRupees: 99,
        requireSyncBeforeReanalysis: true,
        analytics: { trackAuditCost: true, trackAverageScore: true, trackPlatformUsage: true, trackAuditHistory: true },
      });
      syncStatusModel.findOne.mockReturnValue({ lean: jest.fn().mockResolvedValue(null) }); // no changes recorded
      auditModel.countDocuments.mockResolvedValue(1);
      const { profileFingerprint } = require("./profile-fingerprint.util");
      const same = profileFingerprint({
        profile: await influencerModel.findById().lean(),
        completion: 80,
        flags: [],
        eligibility: { eligible: true, blockers: [] },
      });
      auditModel.findOne.mockReturnValue(q({ profileFingerprint: same, userType: "Influencer" }));

      await expect(service.createReanalysisOrder("user-1", "influencer")).rejects.toThrow(
        "Nothing has changed since your last score",
      );
      expect(razorpayService.createOrder).not.toHaveBeenCalled();
    });

    it("allows the order once a Sync has detected changes", async () => {
      settingsService.getSettings.mockResolvedValue({
        aiEnabled: false,
        aiModel: "claude-sonnet-5",
        anonymousPreviewEnabled: true,
        freeAuditCount: 1,
        platformsEnabled: { instagram: true, youtube: true, facebook: true, linkedin: true },
        reanalysisCooldownDays: 0,
        reanalysisFeeRupees: 99,
        requireSyncBeforeReanalysis: true,
        analytics: { trackAuditCost: true, trackAverageScore: true, trackPlatformUsage: true, trackAuditHistory: true },
      });
      syncStatusModel.findOne.mockReturnValue({
        lean: jest.fn().mockResolvedValue({ platforms: { YouTube: { hasChanges: true } } }),
      });
      auditModel.countDocuments.mockResolvedValue(1);
      auditModel.findOne.mockReturnValue(q({ profileFingerprint: "irrelevant", userType: "Influencer" }));

      await expect(
        service.createReanalysisOrder("507f1f77bcf86cd799439011", "influencer"),
      ).resolves.toBeDefined();
      expect(razorpayService.createOrder).toHaveBeenCalled();
    });
  });
});
