// GENERATED FILE -- DO NOT EDIT BY HAND.
// Source: openapi/daemon.yaml
// Regenerate: `npm run api-client:generate`. Verify (CI): `npm run api-client:check`.
// See scripts/generate-api-client.mjs and MASTER-PLAN §7A.

export interface components {
  schemas: {
    DailyProgressCount: ({
      precision: "unavailable";
      value: null;
    }) | ({
      precision: "exact" | "at_least";
      value: number;
    });
    ExpectedDailyProgressSource: {
      id: string;
      repository: string;
      kind: "pull_requests" | "ledger_activity" | "deployments";
      instanceId: string | null;
      required: boolean;
    };
    DailyProgressSource: {
      id: string;
      repository: string;
      kind: "pull_requests" | "ledger_activity" | "deployments";
      instanceId: string | null;
      required: boolean;
      state: "complete" | "partial" | "stale" | "not_collected" | "unavailable" | "unauthorized";
      lastAttemptAt: string | null;
      lastSuccessAt: string | null;
      coverageStart: string | null;
      coverageThrough: string | null;
      nextDueAt: string | null;
      reason: string | null;
    };
    DailyProgressEvent: {
      id: string;
      repository: string;
      kind: "merged" | "activity" | "deployment";
      sourceId: string;
      occurredAt: string;
      observedAt: string;
      fleetAttribution: "confirmed" | "unknown" | "non_fleet";
      taskIds: (string)[];
      title: string;
      url: string | null;
    };
    /** daily-progress-v1. Counts use the retained population, independently of this bounded evidence page. Missing evidence is unavailable, not a measured zero. Merges, observed activity, independent deployment evidence and present open work retain separate meanings and clocks. */
    DailyProgressReport: {
      version: "daily-progress-v1";
      scope: ({
        kind: "all";
      }) | ({
        kind: "repository";
        repository: string;
      });
      reportDate: string;
      timeZone: string;
      windowStart: string;
      windowEnd: string;
      revision: number;
      correctionReason: string | null;
      generatedAt: string;
      phase: "provisional" | "finalizing" | "complete" | "corrected";
      coverage: {
        state: "complete" | "partial" | "stale" | "not_collected" | "unavailable" | "unauthorized";
        expectedRepositories: (string)[];
        includedRepositories: (string)[];
        expectedSources: (ExpectedDailyProgressSource)[];
        sources: (DailyProgressSource)[];
      };
      totals: {
        mergedChanges: DailyProgressCount;
        completedTasks: DailyProgressCount;
      };
      events: (DailyProgressEvent)[];
      page: {
        totalEvents: number;
        nextCursor: string | null;
      };
      currentWork: {
        asOf: string;
        items: ({
          repository: string;
          id: string;
          title: string;
          url: string | null;
        })[];
      } | null;
    };
    DailyProgressView: {
      view: "daily-progress";
      version: 1;
      generatedAt: string;
      asOf: string | null;
      stale: boolean;
      sources: (ViewSource)[];
      data: DailyProgressReport;
    };
    ImprovementThreadRequest: {
      repository: string;
      opportunityId: string;
      snapshotId: string;
      goal: string;
      constraints?: (string)[];
      idempotencyKey: string;
      instance?: string;
    };
    ImprovementFailure: {
      state: "invalid_request" | "source_unavailable" | "source_stale" | "conflict" | "busy" | "uncertain";
      reason: string;
      requestId?: string;
    };
    ImprovementSavedResult: {
      state: "saved";
      version: "improvement-thread-v1";
      requestId: string;
      threadId: string;
      proposalId: string;
      repository: string;
      instance: string;
      snapshotId: string;
      opportunityId: string;
      reused: boolean;
      planning: {
        state: "not_requested";
      };
      execution: {
        state: "not_requested";
      };
    };
    ImprovementPlanReceipt: {
      state: "plan_pr_opened";
      prUrl: string;
      branch: string;
      taskIds: (string)[];
      taskIdsState: "observed" | "unavailable";
      recordedAt: string;
      nativeReceiptId: string;
    };
    ImprovementNativeMessage: {
      threadId: string;
      role: "escalation" | "reply";
      body: string;
      seq: number;
      ts: number;
      /** Native Inbox message metadata. Source context and operator audit are facts; they grant no execution authority. */
      extra?: Record<string, never>;
    };
    ImprovementThreadView: {
      state: "saved";
      version: "improvement-thread-v1";
      requestId: string;
      threadId: string;
      proposalId: string;
      repository: string;
      instance: string;
      snapshotId: string;
      opportunityId: string;
      currentRequestId: string;
      goal: string;
      constraints: (string)[];
      goalDigest: string;
      source: {
        state: "current" | "stale" | "unavailable";
        reason: unknown;
      };
      correspondence: {
        state: "linked" | "unknown";
        pendingInputs: unknown;
        pendingWork: unknown;
      };
      /** At most 512 KiB of native messages. Use nextBeforeSeq to read earlier messages. */
      messages: (ImprovementNativeMessage)[];
      messageCount: number;
      messagesPartial: boolean;
      nextBeforeSeq: unknown;
      drafting: {
        state: "not_requested" | "requested" | "ready" | "unavailable" | "refused";
        digest: unknown;
        fragmentYaml: unknown;
        reason: unknown;
        operationId?: string;
        sourceRequestId?: string;
      };
      filing: {
        state: "not_requested" | "requested" | "plan_pr_opened" | "refused" | "uncertain";
        operationId?: string;
        sourceRequestId?: string;
        receipt?: ImprovementPlanReceipt;
        reason?: unknown;
      };
      execution: {
        state: "not_requested";
      };
    };
    ImprovementDraftRequest: {
      requestId: string;
      goalDigest: string;
      idempotencyKey: string;
    };
    ImprovementFileRequest: {
      requestId: string;
      goalDigest: string;
      idempotencyKey: string;
      draftDigest: string;
    };
    ImprovementAction: {
      version: "improvement-action-v1";
      operationId: string;
      kind: "draft" | "file";
      requestId: string;
      proposalId: string;
      actorId: string;
      payloadHash: string;
      goalDigest: string;
      draftDigest: unknown;
      requestedAt: string;
      state: "prepared" | "requested" | "waiting" | "completed" | "refused" | "uncertain";
      reason: unknown;
      receipt: unknown;
    };
    ImprovementActionRequested: {
      state: "requested";
      operation: ImprovementAction;
      execution: {
        state: "not_requested";
      };
    };
    ImprovementActionObserved: {
      state: "observed";
      operation: ImprovementAction;
      execution: {
        state: "not_requested";
      };
    };
    ProductId: string;
    ProductRequestId: string;
    ProductRevision: number;
    ProductResearchLink: {
      label: string;
      /** HTTP(S) only; credentials and token, access_token, api_key or x-vercel-protection-bypass query keys are refused. */
      url: string;
    };
    /** Private operator proposals. Text is trimmed and must remain nonempty. Requested repository and resources confer no execution authority. The resulting stored product must fit 24576 bytes. */
    ProductBrief: {
      idea: string;
      name?: string;
      portfolio?: string;
      objective?: string;
      constraints?: (string)[];
      decisions?: ({
        key: string;
        value: string;
        provenance: {
          kind: "operator" | "research" | "recommendation";
          reference?: string;
        };
      })[];
      research?: (ProductResearchLink)[];
      requestedRepository?: {
        owner: string;
        name: string;
      };
      resourceEnvelope?: {
        budgetUsd: number;
        maxConcurrentBuilds: number;
        existingSetupOnly: boolean;
      };
    };
    /** At most 65536 raw request bytes. Omit id and use expectedRevision 0 to create; an update names its existing product and current revision. Ownership comes only from verifiedActor. Reusing requestId with the same normalized command replays its original receipt; a changed command conflicts. Owner, verified repository, stage evidence and execution authority fields are rejected. A changed brief advances objectiveRevision; every accepted write advances revision. */
    ProductWrite: {
      version: "product-intent-v1";
      requestId: ProductRequestId;
      id?: ProductId;
      expectedRevision: number;
      brief: ProductBrief;
    };
    ProductRepositoryIdentity: {
      provider: "github";
      id: number;
      owner: string;
      name: string;
      defaultBranch: string;
      visibility: "public" | "private" | "internal";
      verifiedAt: string;
    };
    ProductStageEvidence: {
      id: string;
      stage: "research" | "repository" | "plan" | "build" | "review" | "deploy" | "improve";
      outcome: "proposed" | "queued" | "admitted" | "running" | "succeeded" | "failed" | "unknown" | "blocked";
      objectiveRevision: ProductRevision;
      observedAt: string;
      receipt?: ProductEvidenceReceipt;
      references: (ProductResearchLink)[];
    };
    ProductRunReceipt: (ProductLocalRunReceipt) | (ProductHostedRunReceipt);
    ProductEvidenceReceipt: (ProductLocalRunReceipt) | (ProductHostedRunReceipt) | (ProductDeployReceipt) | (ProductPhoneReceipt);
    ProductLocalRunReceipt: {
      channel: "local";
      actor: string;
      productId: ProductId;
      objectiveRevision: ProductRevision;
      operationId: string;
      runId: string;
      taskId: string;
      repository: {
        id: ProductRevision;
        owner: string;
        name: string;
      };
      head: string;
      execution: "running" | "ended" | "silent" | "unknown";
      qualification: {
        producer: "core-author" | "consumer" | "unavailable";
        verdict: "passed" | "failed" | "partial" | "unknown";
        tests: number;
        suites: number;
        reason: string;
        originalVerdict?: string;
        reference?: string;
        digest?: string;
      };
    };
    ProductHostedRunReceipt: {
      channel: "hosted";
      actor: string;
      productId: ProductId;
      objectiveRevision: ProductRevision;
      operationId: string;
      runId: string;
      taskId: string;
      repository: {
        id: ProductRevision;
        owner: string;
        name: string;
      };
      head: string;
      execution: "running" | "ended" | "silent" | "unknown";
      contexts: ({
        name: string;
        conclusion: string;
      })[];
      review: "success" | "failure" | "pending" | "absent" | "unknown";
      reason: string;
    };
    ProductCaseRunEvidence: ({
      id: string;
      reference: string;
      outcome: "proposed" | "queued" | "admitted" | "running" | "succeeded" | "failed" | "unknown" | "blocked";
      current: boolean;
      receipt?: ProductRunReceipt;
    })[];
    ProductCaseDeployEvidence: ({
      id: string;
      reference: string;
      outcome: "proposed" | "queued" | "admitted" | "running" | "succeeded" | "failed" | "unknown" | "blocked";
      current: boolean;
      receipt?: ProductDeployReceipt;
    })[];
    ProductDeployReceipt: {
      channel: "deploy";
      actor: string;
      productId: ProductId;
      objectiveRevision: ProductRevision;
      operationId: string;
      repository: {
        id: ProductRevision;
        owner: string;
        name: string;
      };
      projectId: string;
      teamId: string;
      deploymentId: string | null;
      providerCreatedAt: number | null;
      target: "preview" | "production" | null | null;
      commit: string | null;
      url: string | null;
      readyState: string | null;
      servedStatus: number | null;
      outcome: "succeeded" | "failed" | "running" | "unknown" | "blocked";
      reason: string;
      /** Original admitted revision and digest of the sorted deployment receipt identities, for partial observation resumption. */
      observation?: {
        expectedRevision: ProductRevision;
        receiptSetDigest: string;
      };
    };
    /** An operator attestation of a physical phone browser observation, never automated device verification. */
    ProductPhoneReceipt: {
      channel: "mobile";
      actor: string;
      productId: ProductId;
      objectiveRevision: ProductRevision;
      repository: {
        id: ProductRevision;
        owner: string;
        name: string;
      };
      provenance: "operator-attested";
      source: "physical-phone-browser";
      deployEvidenceId: string;
      deploymentId: string;
      target: "preview" | "production";
      commit: string;
      url: string;
      platform: "ios" | "android";
      browser: string;
      deviceModel: string;
      scenarioId: string;
      outcome: "passed" | "failed" | "blocked";
      observedAt: string;
    };
    ProductCasePhoneEvidence: ({
      id: string;
      reference: string;
      outcome: "passed" | "failed" | "blocked" | "unknown";
      platform: "ios" | "android" | null | null;
      provenance: "operator-attested" | "unverified";
      current: boolean;
      receipt?: ProductPhoneReceipt;
    })[];
    /** Latest observed outcome per platform for the current objective; an absent platform is unverified. */
    ProductPhoneCoverage: {
      ios: "passed" | "failed" | "blocked" | "unverified";
      android: "passed" | "failed" | "blocked" | "unverified";
    };
    ProductReceipt: {
      operationId: string;
      productId: ProductId;
      revision: ProductRevision;
      objectiveRevision: ProductRevision;
      savedAt: string;
      payloadDigest: string;
      recordDigest: string;
    };
    ProductProjection: {
      version: "product-intent-v1";
      id: ProductId;
      revision: ProductRevision;
      objectiveRevision: ProductRevision;
      createdAt: string;
      updatedAt: string;
      brief: ProductBrief;
      repository: (ProductRepositoryIdentity) | (null);
      stageEvidence: (ProductStageEvidence)[];
      executionAuthority: "none";
      history: (ProductReceipt)[];
    };
    ProductSummary: {
      id: ProductId;
      revision: ProductRevision;
      objectiveRevision: ProductRevision;
      createdAt: string;
      updatedAt: string;
      name: string;
      portfolio?: string;
    };
    ProductListResponse: {
      version: "product-intent-v1";
      products: (ProductSummary)[];
    };
    ProductReadResponse: {
      version: "product-intent-v1";
      product: ProductProjection;
    };
    ProductReceiptResponse: {
      version: "product-intent-v1";
      receipt: ProductReceipt;
    };
    ProductWriteResponse: {
      version: "product-intent-v1";
      receipt: ProductReceipt;
      replayed: boolean;
    };
    ProductError: {
      version: "product-intent-v1";
      error: "invalid_identity" | "invalid_input" | "not_found" | "stale_revision" | "idempotency_conflict" | "capacity" | "busy" | "corrupt" | "unavailable" | "outcome_unknown" | "recovery_required" | "request_too_large";
    };
    /** The service's scope, tier or sensitivity gate refused access before the product handler. */
    ProductAccessError: {
      error: "unauthorized" | "forbidden";
      required_scope?: "read" | "write";
      required_tier?: "middle";
      required_sensitivity?: "sensitive";
    };
    ProductResearchRequest: {
      version: "product-research-v1";
      requestId: ProductRequestId;
      productId: ProductId;
      expectedObjectiveRevision: number;
      answers?: ({
        questionId: string;
        answer: string;
      })[];
    };
    /** One durable research run. executionAuthority is always none; provider is the configured one or null. */
    ProductResearchRun: {
      id: string;
      objectiveRevision: ProductRevision;
      productRevision: ProductRevision;
      outcome: "completed" | "unavailable" | "failed";
      failure?: "provider_error" | "invalid_output" | "over_budget";
      provider: string | null;
      budgetUsd: number;
      spendUsd: number;
      sources: ({
        label: string;
        url: string;
        disposition: "data";
      })[];
      summary?: string;
      executionAuthority: "none";
      startedAt: string;
      finishedAt: string;
    };
    ProductResearchResponse: {
      version: "product-research-v1";
      productId: ProductId;
      objectiveRevision: ProductRevision;
      replayed: boolean;
      run: (ProductResearchRun) | (null);
      open: ({
        id: string;
        text: string;
        origin: "catalog" | "provider";
      })[];
      accepted: ({
        questionId: string;
        text: string;
        answer: string;
        answeredAt: string;
      })[];
    };
    ProductResearchError: {
      version: "product-research-v1";
      error: "invalid_identity" | "invalid_input" | "not_found" | "stale_revision" | "idempotency_conflict" | "capacity" | "busy" | "corrupt" | "unavailable" | "outcome_unknown" | "recovery_required" | "request_too_large" | "already_answered";
    };
    /** At most 4096 raw request bytes. action adopt requires the exact provider repositoryId and never creates; action create must not carry repositoryId. owner and name must match the product's requestedRepository when it has one. Reusing requestId with the same command replays its receipt; a changed command conflicts. Ownership comes only from verifiedActor. */
    ProductRepositoryCommand: {
      version: "product-repository-v1";
      requestId: ProductRequestId;
      productId: ProductId;
      action: "adopt" | "create";
      owner: string;
      name: string;
      visibility: "public" | "private";
      repositoryId?: number;
      expectedRevision: number;
      expectedObjectiveRevision: number;
    };
    ProductRepositoryReceipt: {
      operationId: string;
      productId: ProductId;
      action: "adopt" | "create";
      outcome: "adopted" | "created";
      repository: ProductRepositoryIdentity;
      completedAt: string;
      objectiveRevision: number;
      payloadDigest: string;
    };
    ProductRepositoryResponse: {
      version: "product-repository-v1";
      receipt: ProductRepositoryReceipt;
      replayed: boolean;
    };
    ProductRepositoryError: {
      version: "product-repository-v1";
      error: "invalid_identity" | "invalid_input" | "not_found" | "repository_not_found" | "repository_conflict" | "idempotency_conflict" | "creation_denied" | "capacity" | "busy" | "corrupt" | "unavailable" | "provider_unreadable" | "outcome_unknown" | "request_too_large" | "stale_revision" | "recovery_required";
    };
    /** The service's scope, tier or confirmation gate refused access before the repository handler. */
    ProductRepositoryAccessError: {
      error: "unauthorized" | "forbidden" | "confirm_nonce_required";
      required_scope?: "write";
      required_tier?: "high";
    };
    /** A server observation of the exact repository a create or adopt would act on, taken at observedAt. It is informational: it writes nothing and authorizes nothing, and the mutation rechecks every prerequisite itself. state ready means the exact adoption target exists, or the creation target is absent and the owner namespace allows creation. absent, conflict, stale, denied and unavailable are never ready; reasons name why. creation reports the provider's answer for the owner namespace and is not_checked when the repository read did not succeed or a product-level state decided first. */
    ProductRepositoryPreview: {
      version: "product-repository-preview-v1";
      productId: ProductId;
      revision: number;
      objectiveRevision: number;
      action: "adopt" | "create";
      target: {
        owner: string;
        name: string;
      };
      state: "ready" | "absent" | "conflict" | "stale" | "denied" | "unavailable";
      reasons: ("stale_revision" | "requested_repository_mismatch" | "product_already_bound" | "bound_repository_mismatch" | "repository_exists" | "repository_absent" | "provider_unreadable" | "creation_denied" | "creation_unknown")[];
      repository: ({
        provider: "github";
        id: number;
        owner: string;
        name: string;
        defaultBranch: string;
        visibility: "public" | "private" | "internal";
      }) | (null);
      creation: "user" | "org" | "denied" | "unknown" | "not_checked";
      observedAt: string;
    };
    ProductDeploymentRepository: {
      id: number;
      owner: string;
      name: string;
    };
    /** At most 4096 raw request bytes. action adopt requires the exact provider projectId and never creates; action create must not carry projectId. repository must be the GitHub repository the product is verified to be bound to, and teamId the server-configured Vercel team. Reusing requestId with the same command replays its receipt; a changed command conflicts. Ownership comes only from verifiedActor. Credentials are server-held and never accepted here. */
    ProductDeploymentCommand: {
      version: "product-deployment-v1";
      requestId: ProductRequestId;
      productId: ProductId;
      action: "adopt" | "create";
      teamId: string;
      projectName: string;
      projectId?: string;
      repository: ProductDeploymentRepository;
      expectedRevision: number;
      expectedObjectiveRevision: number;
    };
    ProductDeploymentProject: {
      provider: "vercel";
      id: string;
      name: string;
      teamId: string;
      repository: ProductDeploymentRepository;
      verifiedAt: string;
    };
    /** Binding a project proves none of these; each stays its own independent evidence field. */
    ProductDeploymentEvidence: {
      sourceSha: null;
      deployment: "none";
      servedRoute: "unverified";
      physicalDevice: "unverified";
    };
    ProductDeploymentReceipt: {
      operationId: string;
      productId: ProductId;
      action: "adopt" | "create";
      outcome: "adopted" | "created";
      project: ProductDeploymentProject;
      deployed: false;
      playable: false;
      evidence: ProductDeploymentEvidence;
      completedAt: string;
      objectiveRevision: number;
      payloadDigest: string;
    };
    ProductDeploymentResponse: {
      version: "product-deployment-v1";
      receipt: ProductDeploymentReceipt;
      replayed: boolean;
    };
    ProductDeploymentError: {
      version: "product-deployment-v1";
      error: "invalid_identity" | "invalid_input" | "not_found" | "project_not_found" | "repository_required" | "repository_mismatch" | "team_mismatch" | "project_conflict" | "idempotency_conflict" | "stale_revision" | "capacity" | "creation_denied" | "not_configured" | "busy" | "corrupt" | "unavailable" | "provider_unreadable" | "outcome_unknown" | "recovery_required" | "request_too_large";
    };
    ProductEvaluationVersions: {
      objectiveVersion: string;
      evaluatorVersion: string;
    };
    /** One held-out cell. A null score is a missing measurement and stays unknown; it is never read as zero or as a pass. */
    ProductEvaluationHoldout: {
      kind: "geography" | "device";
      id: string;
      baseline: number | null;
      candidate: number | null;
    };
    ProductEvaluationEvidence: {
      channel: "replay" | "bot" | "device";
      reference: string;
    };
    ProductEvaluationProposalCommand: {
      summary: string;
      pullRequests: number;
      costUsd: number;
    };
    /** At most 16384 raw request bytes. objective names the held-out objective and evaluator version once; baseline and candidate must both have been measured against exactly it, or the comparison is refused as objective_changed. Every holdout cell is judged separately; a candidate below its baseline refuses the comparison as holdout_failed. Reusing requestId with the same command replays its receipt; a changed command conflicts. Ownership comes only from verifiedActor. The proposal can request no authority: spend above the product's own resource envelope is refused. */
    ProductEvaluationCommand: {
      version: "product-evaluation-v1";
      requestId: ProductRequestId;
      productId: ProductId;
      expectedRevision: number;
      expectedObjectiveRevision: number;
      objective: ProductEvaluationVersions;
      baseline: ProductEvaluationVersions;
      candidate: ProductEvaluationVersions;
      holdouts: (ProductEvaluationHoldout)[];
      evidence: (ProductEvaluationEvidence)[];
      proposal: ProductEvaluationProposalCommand;
    };
    ProductEvaluationHoldoutResult: {
      kind: "geography" | "device";
      id: string;
      baseline: number | null;
      candidate: number | null;
      outcome: "held" | "regressed" | "unknown";
    };
    ProductEvaluationCoverage: {
      geography: "held" | "regressed" | "unknown";
      device: "held" | "regressed" | "unknown";
    };
    ProductEvaluationProposal: {
      summary: string;
      pullRequests: number;
      costUsd: number;
      state: "proposed";
    };
    /** Bots and replays prove geometry and rule invariants only; each human or physical judgement stays its own unverified field. */
    ProductEvaluationAcceptance: {
      humanFun: "unverified";
      recognizableGeography: "unverified";
      originality: "unverified";
      physicalDevice: "unverified";
    };
    ProductEvaluationReceipt: {
      operationId: string;
      productId: ProductId;
      objectiveRevision: number;
      objective: ProductEvaluationVersions;
      baseline: ProductEvaluationVersions;
      candidate: ProductEvaluationVersions;
      holdouts: (ProductEvaluationHoldoutResult)[];
      coverage: ProductEvaluationCoverage;
      /** The fraction of held-out cells that were actually measured. */
      confidence: number;
      verdict: "reviewable" | "unknown" | "refused";
      refusal?: "objective_changed" | "holdout_failed";
      evidence: (ProductEvaluationEvidence)[];
      proposal: ProductEvaluationProposal;
      acceptance: ProductEvaluationAcceptance;
      executionAuthority: "none";
      autoDeploy: false;
      deployed: false;
      recordedAt: string;
      payloadDigest: string;
    };
    ProductEvaluationResponse: {
      version: "product-evaluation-v1";
      receipt: ProductEvaluationReceipt;
      replayed: boolean;
    };
    ProductEvaluationError: {
      version: "product-evaluation-v1";
      error: "invalid_identity" | "invalid_input" | "not_found" | "stale_revision" | "idempotency_conflict" | "capacity" | "busy" | "corrupt" | "unavailable" | "outcome_unknown" | "recovery_required" | "objective_changed" | "holdout_failed" | "budget_exceeded" | "request_too_large";
    };
    ProductCaseImport: {
      version: "product-intent-v1";
      requestId: ProductRequestId;
      expectedRevision: 0;
      brief: ProductBrief;
    };
    ProductCaseAdopt: {
      version: "product-repository-v1";
      requestId: ProductRequestId;
      productId: ProductId;
      action: "adopt";
      owner: string;
      name: string;
      visibility: "public" | "private";
      repositoryId: number;
      expectedRevision: number;
      expectedObjectiveRevision: number;
    };
    ProductCasePlan: {
      requestId: ProductRequestId;
      productId: ProductId;
      expectedRevision: number;
      expectedObjectiveRevision: number;
      planEvidenceId: string;
      taskId: string;
      pullRequest: number;
    };
    /** A saved product by identity and revision only. A pull request, brief text or budget is never accepted. */
    ProductCasePropose: {
      requestId: ProductRequestId;
      productId: ProductId;
      expectedRevision: number;
      expectedObjectiveRevision: number;
    };
    /** The durable plan-operation observation. pending, proposed, refused, unknown, changed-brief and stale-target stay distinct; a pending or proposed operation is never an approved or merged plan. */
    ProductPlanOperation: {
      operationId: string;
      state: "pending" | "proposed" | "refused" | "unknown" | "changed-brief" | "stale-target";
      mode: "create" | "clarify";
      planEvidenceId: string;
      repository: {
        id: number;
        owner: string;
        name: string;
      };
      targetHead: string;
      revision: number;
      objectiveRevision: number;
      briefDigest: string;
      requestedAt: string;
      /** The correlated plan pull request */
      proposal?: string;
      /** An optional, bounded, observational structural report. It is never tested, implemented, exhaustive or semantically reviewed, and no verification, product-case or build admission reads it. Excerpts are untrusted text. Absent on a response from a server that predates it. */
      requirementCoverage?: {
        version: "product-plan-requirement-coverage-v1";
        basis: "structural-unreviewed";
        reportId: string;
        binding: {
          operationId: string;
          briefDigest: string;
          objectiveRevision: number;
          targetHead: string;
        };
        source: {
          state: "available" | "source-unavailable";
        };
        inventory: {
          state: "available" | "inventory-unavailable";
          exhaustive: false;
          digest?: string;
          itemCount: number;
          items: ({
            pointer: string;
            kind: "idea" | "constraint" | "decision";
            /** Untrusted brief text */
            excerpt: string;
            textDigest: string;
          })[];
        };
        mapping: {
          state: "available" | "mapping-unavailable";
          reason?: "no-proposal" | "brief-unavailable" | "transport-unreadable" | "report-absent" | "report-invalid" | "report-incompatible" | "snapshot-unresolved";
          head?: string;
          snapshotDigest?: string;
          reportDigest?: string;
        };
        entries: ({
          pointer: string;
          state: "linked" | "unmapped" | "deferred" | "coverage-unavailable" | "reference-unresolved";
          taskId?: string;
          /** Untrusted proof text named by the proposal. */
          proof?: string;
          /** Untrusted deferral rationale. */
          rationale?: string;
        })[];
        counts: {
          linked: number;
          unmapped: number;
          deferred: number;
          unresolved: number;
        };
      };
    };
    ProductCaseDeploymentObservation: {
      productId: ProductId;
      expectedRevision: ProductRevision;
      expectedObjectiveRevision: ProductRevision;
      operationId: string;
    };
    /** Requires an operator-session actor and a succeeded deploy receipt for this product, objective and repository. Deployment details are copied from that receipt. Repeating the same observation replays its durable receipt. */
    ProductCasePhoneObservation: {
      productId: ProductId;
      expectedRevision: ProductRevision;
      expectedObjectiveRevision: ProductRevision;
      deployEvidenceId: string;
      platform: "ios" | "android";
      browser: string;
      deviceModel: string;
      scenarioId: string;
      outcome: "passed" | "failed" | "blocked";
      observedAt: string;
    };
    /** At most 65536 raw bytes. Import an approved brief, adopt its existing repository, verify a merged reviewed plan, propose one native plan for the saved brief, request one guarded build, observe provider deployments of a persisted project binding, or attest a physical-phone browser observation of a recorded deployment. Client deployment details and verification fields are rejected. */
    ProductCaseCommand: ({
      version: "product-case-v1";
      action: "import";
      command: ProductCaseImport;
    }) | ({
      version: "product-case-v1";
      action: "adopt";
      command: ProductCaseAdopt;
    }) | ({
      version: "product-case-v1";
      action: "plan";
      command: ProductCasePlan;
    }) | ({
      version: "product-case-v1";
      action: "build";
      command: ProductBuildCommand;
    }) | ({
      version: "product-case-v1";
      action: "propose";
      command: ProductCasePropose;
    }) | ({
      version: "product-case-v1";
      action: "observe-deployment";
      command: ProductCaseDeploymentObservation;
    }) | ({
      version: "product-case-v1";
      action: "observe-phone";
      command: ProductCasePhoneObservation;
    });
    ProductCaseResponse: {
      version: "product-case-v1";
      productId: ProductId;
      revision: number;
      objectiveRevision: number;
      replayed: boolean;
      evidence: {
        source: ({
          id: string;
          reference: string;
        })[];
        local: ProductCaseRunEvidence;
        hosted: ProductCaseRunEvidence;
        review: ({
          id: string;
          reference: string;
        })[];
        merge: ({
          id: string;
          reference: string;
        })[];
        deploy: ProductCaseDeployEvidence;
        mobile: ProductCasePhoneEvidence;
      };
      mobileCoverage: ProductPhoneCoverage;
      build?: ProductBuildReceipt;
      planOperation?: ProductPlanOperation;
    };
    ProductCaseError: {
      version: "product-case-v1";
      error: "invalid_identity" | "invalid_input" | "not_found" | "stale_revision" | "idempotency_conflict" | "capacity" | "busy" | "corrupt" | "unavailable" | "outcome_unknown" | "recovery_required" | "request_too_large" | "repository_missing" | "repository_not_found" | "repository_conflict" | "provider_unreadable" | "plan_not_approved" | "target_not_enrolled" | "target_unreadable" | "target_daemon_missing" | "runner_missing" | "bootstrap_unverified" | "task_not_found" | "task_unreadable" | "task_stale" | "task_claimed" | "task_merged" | "budget_exceeded" | "concurrency_exceeded" | "fleet_halted" | "kick_failed" | "creation_denied" | "envelope_missing" | "handoff_unavailable" | "runner_config_missing" | "runner_config_invalid" | "binding_not_found" | "operator_required" | "deployment_not_qualified" | "repository_required" | "repository_mismatch" | "team_mismatch" | "project_not_found" | "project_conflict" | "not_configured";
      /** Why, in words, when the code alone leaves the operator nothing to act on (W1-T14723). */
      detail?: string;
    };
    /** At most 4096 raw request bytes. Names one task the target repository's own plan filed for the product's approved plan evidence. Reusing requestId with the same command replays its receipt; a changed command conflicts. Ownership comes only from verifiedActor. */
    ProductBuildCommand: {
      version: "product-build-v1";
      requestId: ProductRequestId;
      productId: ProductId;
      planEvidenceId: string;
      taskId: string;
      expectedRevision: number;
      expectedObjectiveRevision: number;
    };
    ProductBuildEvidence: {
      outcome: "queued" | "admitted" | "running";
      observedAt: string;
    };
    /** outcome is the furthest independently recorded phase; queued is never reported as running. */
    ProductBuildReceipt: {
      operationId: string;
      productId: ProductId;
      taskId: string;
      planEvidenceId: string;
      outcome: "queued" | "admitted" | "running";
      repository: {
        id: number;
        owner: string;
        name: string;
      };
      objectiveRevision: number;
      payloadDigest: string;
      queuedAt: string;
      evidence: (ProductBuildEvidence)[];
    };
    ProductBuildResponse: {
      version: "product-build-v1";
      receipt: ProductBuildReceipt;
      replayed: boolean;
    };
    ProductBuildError: {
      version: "product-build-v1";
      error: "invalid_identity" | "invalid_input" | "not_found" | "stale_revision" | "idempotency_conflict" | "capacity" | "busy" | "corrupt" | "unavailable" | "outcome_unknown" | "recovery_required" | "request_too_large" | "repository_missing" | "repository_not_found" | "repository_conflict" | "provider_unreadable" | "plan_not_approved" | "target_not_enrolled" | "target_unreadable" | "target_daemon_missing" | "runner_missing" | "bootstrap_unverified" | "task_not_found" | "task_unreadable" | "task_stale" | "task_claimed" | "task_merged" | "budget_exceeded" | "concurrency_exceeded" | "fleet_halted" | "kick_failed";
    };
    /** The service's scope, tier or confirmation gate refused access before the build handler. */
    ProductBuildAccessError: {
      error: "unauthorized" | "forbidden" | "confirm_nonce_required";
      required_scope?: "write";
      required_tier?: "high";
    };
    /** Bounded read-only answer-v1; missing evidence is explicit and citations are dated. */
    OperatorAgentAnswer: {
      version: "answer-v1";
      repository: string | null;
      instance: string;
      lens: "current-repository";
      coverage: "verified" | "partial" | "unavailable" | "unsupported";
      answer: string;
      generatedAt: string;
      citations: ({
        sourceId: string;
        observedAt: string;
        freshness: "verified" | "stale";
        label: string;
        value: string;
      })[];
      missingSources: ({
        sourceId: string;
        reason: string;
      })[];
    };
    /** action-handoff-v1 preview (W1-T4559). Non-mutating; names the exact target, write tier, consequence, expiry, and recovery verb. The confirmationId is single-use and bound to the verified operator who prepared it. */
    OperatorAgentActionHandoffPreview: {
      version: "action-handoff-v1";
      confirmationId: string;
      intentId: string;
      verb: "fleet.pause" | "fleet.resume";
      capability: string;
      target: {
        kind: "fleet-control";
        instance: string;
        repository: string;
        state: {
          paused: boolean;
          stopped: boolean;
        };
      };
      tier: "low" | "middle";
      consequence: {
        risk: "low" | "medium";
        reversible: boolean;
        summary: string;
      };
      recovery: {
        verb: string;
        capability: string;
        plan: string;
      };
      preparedAt: string;
      expiresAt: string;
      mutated: boolean;
      confirmation: "explicit-operator-confirmation-required";
      existing?: boolean;
    };
    /** The one attributable receipt for a claimed confirmation. `unresolved` means the external outcome is not certified; it is never a success and never an invitation to retry. */
    OperatorAgentActionHandoffReceipt: {
      version: "action-handoff-v1";
      receiptId: string;
      confirmationId: string;
      intentId: string;
      verb: string;
      capability: string;
      instance: string;
      repository: string;
      actorHash: string;
      outcome: "succeeded" | "refused" | "unresolved";
      code: string;
      reason: string;
      at: string;
      automationReceiptId?: string;
      evidenceRef?: string;
    };
    /** A typed refusal; no target was written. A replay names the one stored receipt. */
    OperatorAgentActionHandoffRefusal: {
      version: "action-handoff-v1";
      outcome: "refused" | "unresolved";
      code: string;
      detail?: string;
      receipt?: OperatorAgentActionHandoffReceipt;
    };
    InstanceUnavailable: {
      error: "instance_unavailable";
      status: "unavailable";
      instance: string;
      reason: string;
    };
    /** The JSON error envelope every non-2xx response on the surface returns (src/lib/service.ts's `sendJson` error paths). */
    Error: {
      /** `unauthorized` (401, no/unrecognized bearer token), `forbidden` (403, recognized token missing the required scope), `not_found` (404, no route registered for this method + path), `invalid_request` (400, a write route's JSON body failed validation -- W3-T5's panel-action routes fail loud BEFORE any side effect, src/lib/panel-actions.ts's `jsonAction`), or `internal_error` (500, the route handler threw). */
      error: "unauthorized" | "forbidden" | "not_found" | "invalid_request" | "internal_error";
      /** Present only on a 403 -- the scope the caller's token was missing. */
      required_scope?: "read" | "write";
      /** W1-T4609 -- a human-readable reason accompanying `invalid_request` (400) and a route-level `not_found` (404); the service-level 401/403/404/500 envelopes omit it. */
      detail?: string;
      /** W1-T404 -- present only on a 403 refused for an insufficient WRITE TIER by src/lib/service.ts's dispatch gate, which `enforceWriteTiers` turns on and `rmd serve`'s production wiring sets (W1-T500). `low` (bookkeeping), `middle` (reversible but disruptive, or a spend force multiplier) or `high` (spends money or moves code) -- the tier the caller's credential was missing, alongside `required_scope: write`. */
      required_tier?: "low" | "middle" | "high";
    };
    /** One task's projected merge-state, derived from GitHub (src/lib/status.ts's `StatusProjection` -- never written back to plan/tasks.yaml). This is the per-task "live state" the read-only board (W3-T2) renders. GET /v1/status also carries BoardRow's sparse enrichment below; the bare SSE projection may omit that enrichment. */
    StatusProjection: {
      /** The plan task id (plan/tasks.yaml's `id`). */
      taskId: string;
      /** Derived status label in the plan's vocabulary (src/lib/plan.ts's TaskStatus). */
      status: "queued" | "recon" | "prompted" | "running" | "review" | "fixing" | "diagnosing" | "blocked" | "merged" | "done";
      /** The single fact dependency-gating cares about -- has this task landed? */
      merged: boolean;
      /** Which precedence source resolved this projection (`none` if GitHub was read but had no evidence; `throttled` if GitHub could not be read at all). */
      source: "ledger" | "pr-field" | "trailer" | "correction" | "none" | "throttled";
      prNumber?: number;
      prUrl?: string;
      prState?: string;
      /** The board row's plan title, or its escalation title for a task-less escalation. */
      title?: string;
      risk?: "low" | "medium" | "high";
      /** Present only for a task held in the ops catalog. */
      catalog?: "ops";
      /** The operator-approved public acceptance claims and proofs; other private task fields are withheld. */
      acceptance?: (AcceptanceCriterion)[];
      /** The last ledger activity naming this task; absent when none was observed. */
      lastActivityAt?: string;
      /** Observed accumulated spend for the current in-flight run, including measured zero. */
      liveSpendUsd?: number;
      /** Observed accumulated turns for the current in-flight run. */
      liveTurns?: number;
      /** The run is in flight but has no spend evidence yet; not a measured zero. */
      liveSpendPending?: true;
      /** An open escalation not superseded by a later dispatch; unreadable state keeps it visible. */
      needsHuman?: true;
      escalationIssueUrl?: string;
      escalationTitle?: string;
      /** The escalation's current open state could not be confirmed. */
      escalationUnverified?: true;
      escalationOpenedAt?: string;
      /** Human verification is required and the task has not been credited merged. */
      verifyHumanPending?: true;
      /** An open PR suggests running, without recent worker activity or a live lock. */
      processUnevidenced?: true;
      /** A dispatched run has neither a terminal verdict nor current PR or activity evidence. */
      orphaned?: true;
      /** The row's observed remudero-review state; absent when no PR is attributed. */
      reviewState?: "success" | "failure" | "pending" | "none" | "unreadable" | "not-applicable";
      /** Trailer search hits rejected by the ownership/anchor asserts, each with a machine-readable reason. Present only when a candidate was actually rejected. */
      rejected_candidates?: ({
        pr: string;
        reason: string;
      })[];
      phase?: "recon" | "implement" | "review" | "fix-rung";
      startedAt?: string;
      elapsedMs?: number;
      workerState?: "working" | "tool-executing" | "quiet";
      workerStateSince?: string;
      /** Bounded worker observability. It names the active role/provider/model and the current or last tool, but never carries prompts, tool arguments, or tool output. */
      workerTelemetry?: {
        /** Proven by this task's current run start, never inferred from task id or another event. */
        runId?: string;
        role?: "recon" | "implementer" | "reviewer" | "fixer" | "triage" | "retro" | "unknown";
        provider?: string;
        requestedModel?: string;
        servedModel?: string;
        currentTool?: string;
        currentToolReason?: string;
        currentToolStartedAt?: string;
        lastTool?: {
          name: string;
          durationMs: number;
          completedAt: string;
          outcome?: "success" | "error";
        };
        lastEventAt?: string;
        lastEventKind?: "working" | "tool-executing" | "message";
        firstSignalAt?: string;
        firstSignalLatencyMs?: number;
      };
    };
    /** An unreadable ops catalog is explicit unknown, never a healthy zero count. No private repository identity is exposed. */
    OpsCatalogState: ({
      outcome: "ok";
      taskCount: number;
    }) | ({
      outcome: "unreadable";
      reason: string;
    });
    /** GET /v1/status's body -- one StatusProjection per plan task, as of `generated_at`, plus (W1-T163, when the daemon's per-token last-seen marker store is wired) the calling token's own "since you last checked" recap. */
    StatusSnapshot: {
      opsCatalog?: (OpsCatalogState) & ({
        observedAt: string;
      });
      generated_at: string;
      tasks: (StatusProjection)[];
      /** W1-T163: every recap-worthy event (src/lib/recap.ts) after this token's PRIOR marker -- absent entirely on a daemon with no last-seen store wired; `[]` on this token's first-ever view (nothing to recap FROM). */
      recap?: (RecapEvent)[];
      /** W1-T163: this token's marker value BEFORE this request advanced it -- the timestamp `recap` was computed as-of. Absent alongside `recap` for the same two reasons. */
      sinceCheckpoint?: string;
      /** True iff the GitHub read backing merge state was unreachable this snapshot. */
      github_unreachable?: boolean;
      counts?: StatusCounts;
      spend?: GlanceSpend;
      /** PRs the sweep disposed into a non-progressing class (src/lib/status-board.ts's `BlockedPrBlocker`), re-derived against live merge state every render. */
      blockedPrs?: (BlockedPrRow)[];
      /** Set only when live GitHub state could not be checked; `blockedPrs` is then withheld (empty). */
      blockedPrsUnverifiedReason?: string;
      /** The standing operator merge holds (src/lib/status-board.ts's `MergeHeldRow`). */
      mergeHeld?: (MergeHeldRow)[];
      prQueue?: PrQueueSnapshot;
      modelApprovals?: (ConsoleModelApproval)[];
      taskProjection?: ConsoleStatusTaskProjection;
      /** The provider repair ladder (src/lib/worker-provider.ts's `RepairLadderState`), spliced by src/lib/serve.ts's `withRepairLadder`. `running`, `unreadable` (with `reason`), or `stalled` (with the stall record's fields, which evolve with the ladder and are open here). */
      repairLadder?: {
        state: "running" | "stalled" | "unreadable";
      };
      fleetRuntimeHealth?: FleetRuntimeHealth;
      deployment?: DeploymentCard;
      /** W1-T5373: the needs-you composite's decision count, spliced by src/lib/serve.ts's `withStatusNeedsYou` through the shared `consumeHumanGateCounts`; the same number the nav badge's `inbox.decisions` and the composite's `needsYou` report. Never derived from `counts.blocked`. */
      needsYou?: HumanGateCountSummary;
      staleness?: ConsoleResponseStaleness;
    };
    DeploymentTarget: {
      sha: string;
      digest: string;
    };
    /** Host-published daemon image readiness and the operator confirmation action. */
    DeploymentCard: {
      title: string;
      state: "current" | "build_pending" | "ready" | "deploying" | "succeeded" | "failed" | "unknown";
      reason?: string;
      sha?: string;
      digest?: string;
      observedAt?: string;
      nextCheckAt?: string;
      runtimeAlert?: {
        severity: "critical";
        title: string;
        detail: string;
        remedy: string;
      };
      action: {
        enabled: boolean;
        method: "POST";
        path: string;
        /** Use these exact bytes as the confirmation payload and subsequent request body. */
        payload?: string;
        confirm?: string;
        disabledReason?: string;
      };
      lastReceipt?: {
        outcome: "succeeded" | "failed" | "refused";
        finishedAt: string;
        sha?: string;
        digest?: string;
        reason?: string;
      };
    };
    /** W1-T2858: the host heartbeat's runtime-contract verdict (src/lib/fleet-runtime-health.ts), read from shared state and spliced by src/lib/serve.ts's `withFleetRuntimeHealth`. `unknown` (with `reason`) is a missing, malformed, future-version, stale or unmeasured snapshot -- never a healthy reading. Carries destinations and reason codes only: no host paths, credential or config contents. */
    FleetRuntimeHealth: {
      state: "healthy" | "drift" | "unknown";
      reason?: string;
      observedAt?: string;
      ageMs?: number;
      container?: string;
      checked?: number;
      drift?: ({
        destination: string;
        reason: "missing" | "wrong_source" | "read_only" | "read_write";
      })[];
      /** Present only on `drift`. `remedy` is a NAME for the operator; no action is attached. */
      alert?: {
        severity: "critical";
        title: string;
        detail: string;
        remedy: string;
      };
    };
    /** GET /v1/status's header counts (src/lib/board.ts's `CountSummary`), derived from the same `tasks`. */
    StatusCounts: {
      total: number;
      running: number;
      merged: number;
      queued: number;
      blocked: number;
      /** False when merge state's GitHub read was unreachable -- render unknown, not 0 merged. */
      merged_known: boolean;
    };
    /** The GLANCE strip totals (src/lib/glance.ts's `GlanceSpend`). */
    GlanceSpend: {
      mergedToday: number;
      channel: "fleet";
      spendTodayUsd: number;
      spendWeekUsd: number;
      /** Always null -- no ledger step records operator-session cost; null is unmeasured, never 0. */
      sessionSpendUsd: null;
    };
    BlockedPrRow: {
      kind: "blocked_pr";
      taskId?: string;
      prNumber: number;
      prUrl?: string;
      disposition: string;
      reason: string;
    };
    /** An operator merge hold. `prNumber` and `taskId` are absent for a fleet-scoped hold. */
    MergeHeldRow: {
      prNumber?: number;
      taskId?: string;
      by: string;
      reason: string;
    };
    /** Every current open PR (src/lib/board.ts's `PrQueueSnapshot`). An unreadable or partial index is `complete: false` with no rows and an `unavailableReason`, never stale rows. */
    PrQueueSnapshot: {
      complete: boolean;
      rows: (PrQueueRow)[];
      unavailableReason?: string;
      /** The newest prior complete queue this route cache held; absent until observed. */
      lastGoodAt?: string;
    };
    PrQueueRow: {
      prNumber: number;
      prUrl: string;
      title: string;
      headRefName?: string;
      headSha?: string;
      taskId?: string;
      disposition: string;
      reason: string;
      reviewState: "success" | "failure" | "pending" | "none" | "unreadable" | "not-applicable";
      queueClass: "actionable" | "active" | "ready-held" | "waiting" | "unknown";
      held: boolean;
      snapshotAt: string;
      observedAt?: string;
    };
    ConsoleModelApproval: {
      model: string;
      approvedBy: string;
      approvedAt: string;
      expiresAt?: string;
      expired: boolean;
    };
    /** How much of the plan `tasks` carries (src/lib/serve.ts's `ConsoleStatusTaskProjection`): a truncated list says so, so an omitted task never reads as "no worker". */
    ConsoleStatusTaskProjection: {
      complete: boolean;
      total: number;
      returned: number;
      omitted: number;
      limit: number;
      reason: string;
    };
    /** Trailing seven-day run outcomes from the de-duplicated ledger. `succeeded` counts tasks that took merge credit (`verdict.merged`, or a `verdict` of merged, already_satisfied or awaiting_merge). `failed` counts runs whose verdict is blocked_ci, blocked_review, no_pr, blocked_budget, error_max_budget_usd, blocked_illformed or failed. `superseded` counts such a failure whose task later took merge credit; it is in neither term of `errorrate`. Held, transient and re-queued verdicts (blocked_transient, blocked_containment, handed_off, ...) are in no count. */
    RepoRunOutcomes: {
      succeeded: number;
      failed: number;
      superseded: number;
    };
    /** One repository's health. `status` is the MEASUREMENT state (`verified` = computed from a present ledger, `unknown` = no ledger); `condition` is the OPERATIONAL state, derived in this order: `unknown` (no ledger), `paused` (instance PAUSE or STOP flag), `down` (no `daemon.*` heartbeat within 30 min), `degraded` (an open incident, or more failed than succeeded runs), `idle` (no finished run in 7 days), else `healthy`. `reasons` names each signal that set it. */
    RepoDashboardHealth: {
      status: "verified" | "unknown";
      condition: "healthy" | "degraded" | "down" | "paused" | "idle" | "unknown";
      reasons: (string)[];
      /** Open plan tasks for the repository (not merged, done, retired or merge-credited). */
      queuedtasks: number | null;
      /** The subset of `queuedtasks` whose plan status is `queued`. */
      queued: number | null;
      /** failed / (succeeded + failed) over `runs7d`; null when both are zero or there is no ledger. */
      errorrate: number | null;
      runs7d: (RepoRunOutcomes) | (null);
      /** The newest verdict or merge-credit timestamp in the window. */
      last_run: string | null;
      /** The operating instance's open incidents (incident-lifecycle.json records not `verified`, last seen in 7 days), newest first, at most 12. An empty array is a measured quiet fleet; null means this instance does not operate the repository or its incident store was unreadable (then `reasons` says which). */
      alerts: (string)[] | null;
    };
    /** One provider usage window as the router last read it on a worker assignment. Account-wide, not per repository. */
    RepoSubscriptionWindow: {
      provider: string;
      window: string | null;
      percent_used: number | null;
      resets_at: string | null;
      observed_at: string;
    };
    /** Subscription-billed calls are usage against provider windows, never dollars. */
    RepoSubscriptionUsage: {
      calls7d: number;
      tokens7d: number;
      windows: (RepoSubscriptionWindow)[];
    };
    /** Trailing seven-day worker telemetry from the de-duplicated ledger; each call counts once (its `worker.attempt` receipt when the run wrote one, else the lane's own step row). `tokens7d` is input + output + cache-creation tokens; cache reads are `cache_read_tokens7d`. `cash_usd_7d` sums only `billing_mode: api` calls, and `cost_7d` is the same figure. `modelsused` is the provider-served models plus the canonical selected model of each assignment; a bare alias is never reported. Null fields mean there is no ledger. */
    RepoDashboardTelemetry: {
      measurementClass: "observed" | "not-collected";
      tokens7d: number | null;
      cache_read_tokens7d: number | null;
      cash_usd_7d: number | null;
      cost_7d: number | null;
      subscription: (RepoSubscriptionUsage) | (null);
      modelsused: (string)[] | null;
    };
    /** A repository's EFFECTIVE settings, read-only (W1-T5178). On the operating instance's own repository, `proofpolicy` and `workerpoolsize` come from the instance's plan/policy.yaml and `alertthreshold` from the repository's plan/alert-policy.yaml; each carries `configSource` and `source`, and a value with no readable source stays null with its reason in `reasons` (and `not_computed.settings`). A portfolio row for another repository carries only the three null values; its own instance's summary reports them. */
    RepoDashboardSettings: {
      /** The timeout the acceptance-proof executor enforces. */
      proofpolicy: ({
        timeoutMs: number;
      }) | (null);
      /** The instance's dispatch lane count (plan/policy.yaml sweep.dispatchLanes). */
      workerpoolsize: number | null;
      /** The alert disposition policy — severities eligible to act, and the critical path globs by category. */
      alertthreshold: ({
        actSeverities: (string)[];
        criticalPaths: Record<string, (string)[]>;
      }) | (null);
      /** Whether each value is the organization default or a repository override; null when unread. */
      configSource?: {
        proofpolicy: "organization-default" | "repository-override" | null | null;
        workerpoolsize: "organization-default" | "repository-override" | null | null;
        alertthreshold: "organization-default" | "repository-override" | null | null;
      };
      /** The file (and key) each value was read from; null when unread. */
      source?: {
        proofpolicy: string | null;
        workerpoolsize: string | null;
        alertthreshold: string | null;
      };
      /** The newest read source file's modification time — when the settings last changed, never the read's own clock, so a re-materialize over unchanged files keeps the view's etag. Null when no source file was read. */
      freshness?: string | null;
      /** Why each null setting has no value. */
      reasons?: {
        proofpolicy?: string;
        workerpoolsize?: string;
        alertthreshold?: string;
      };
    };
    /** One repository action. `path` is relative to the operating instance's `/v1/i/<instance>/` prefix: `toggleonoff` is POST control/pause or control/resume (write scope, chosen from the current flag), `viewlogs` is GET recent. `configure` and `test_run` are never available. */
    RepoAction: {
      id: "toggleonoff" | "viewlogs" | "configure" | "test_run";
      available: boolean;
      method?: "GET" | "POST";
      path?: string;
      scope?: "read" | "write";
      reason?: string;
    };
    /** One repository from the instance registry or the validated `.remudero/managed-repos.json` set. The row whose instance serves this route is the OPERATING repository: it alone carries `active`, `alerts`, pause and heartbeat signals, and it also owns every ledger row that names no repository (that instance's gardeners, sweeps and fix lanes). */
    RepoDashboardEntry: {
      /** Canonical `owner/repo` identity. */
      id: string;
      /** Repository name from the canonical identity. */
      reponame: string;
      /** Deterministic GitHub URL for the canonical identity; no GitHub read is implied. */
      repourl: string;
      /** NOT COMPUTED; see `not_computed.connected_at`. */
      connected_at: null;
      /** False when the operating instance is paused or stopped; null for any other row. */
      active: boolean | null;
      managed: boolean;
      source: "managed-repos" | "instance-registry";
      health: RepoDashboardHealth;
      telemetry: RepoDashboardTelemetry;
      settings: RepoDashboardSettings;
      actions: (RepoAction)[];
      /** Why each never-computed field is null, so a consumer removes it instead of showing it as missing. */
      not_computed: {
        connected_at: string;
        settings: string;
      };
    };
    /** GET /v1/repos's portfolio, or GET /v1/repos/summary's single operating repository. An empty `repos` array is a measured empty set; it is not an unavailable response. A cached read also carries `staleness`. */
    RepoDashboardResult: {
      generated_at: string;
      source: "managed-repos" | "instance-registry" | "instance-registry+managed-repos";
      registry?: {
        state: "verified" | "unavailable";
        reason?: string;
      };
      repos: (RepoDashboardEntry)[];
    };
    /** GET /v1/registry's 503 body (src/lib/serve.ts's `buildRegistryRoute`): the repo registry could not be read, or src/lib/instance-registry.ts's `parseInstanceRegistry` refused it. Path-free on purpose -- an fs error embeds the absolute path, so only a code is echoed. A dedicated refusal rather than a member of the shared Error enum, which a consumer switches over exhaustively (packages/daemon-client-smoke). */
    RegistryUnavailable: {
      error: "registry_unavailable";
      /** `unreadable` when the file could not be read, else the parser's `InstanceRegistryErrorCode` (`no_instances_block`, `malformed_line`, `duplicate_instance`, ...). */
      reason: string;
    };
    /** W1-T4227 -- GET /v1/registry: the fleet as projects -> repos -> instances, read from the one registry (`.remudero/daemon-instances.yaml`, src/lib/instance-registry.ts). It carries names, repos and instance prefixes ONLY -- never a path, state dir, credential dir, image or token. `drift` is present only when the host's copy is readable and names a different instance set; `hostRegistry` says how that comparison went. */
    RegistryResult: {
      projects: (RegistryProject)[];
      source: "repo";
      generatedAt: string;
      hostRegistry: "in_sync" | "drifted" | "unreadable" | "malformed";
      drift?: RegistryDrift;
    };
    RegistryProject: {
      /** The project id; an instance that names none belongs to "default". */
      id: string;
      repos: (RegistryRepo)[];
    };
    RegistryRepo: {
      /** owner/name on GitHub. */
      repo: string;
      instances: (RegistryInstance)[];
    };
    RegistryInstance: {
      name: string;
      /** The `/v1/i/<name>` prefix the instance is reached under. */
      prefix: string;
    };
    RegistryDrift: {
      hostOnly: (string)[];
      repoOnly: (string)[];
    };
    /** W1-T163 -- one "since you last checked" row (src/lib/recap.ts): a single ledger event after the caller's per-token marker. */
    RecapEvent: {
      kind: "merged" | "blocked" | "escalated" | "question_answered" | "retro";
      /** The originating ledger line's `task_id` verbatim -- `RETRO` for a fleet-wide retro event. */
      taskId: string;
      ts: string;
      /** A short human-readable detail (verdict string, escalation class, answer text, retro stats). */
      detail?: string;
      /** The plan task's own title -- present only when `taskId` names a real plan task. */
      title?: string;
      /** A same-page `#task=<id>` hash link into the console's task card -- present ONLY when `taskId` names a real plan task (a fleet-wide event like `retro` has none). */
      taskCardLink?: string;
    };
    /** POST /v1/control/pause's body -- drain-and-hold, an optional human-readable reason. */
    PauseRequest: {
      reason?: string;
    };
    PauseResult: {
      paused: boolean;
      reason?: string | null;
    };
    /** POST /v1/control/resume's body -- clears BOTH STOP and PAUSE; reports what it cleared. */
    ResumeResult: {
      clearedStop: boolean;
      clearedPause: boolean;
    };
    /** POST /v1/control/stop's body -- the hard kill, an optional human-readable reason. */
    StopRequest: {
      reason?: string;
    };
    StopResult: {
      stopped: boolean;
      reason?: string | null;
    };
    /** A stable, exact-target assistant control request; retries MUST reuse the same actionId and payload. */
    AssistantControlRequest: {
      actionId: string;
      instance: string;
      action: "pause" | "resume" | "stop";
      reason?: string;
    };
    /** The first durable completion receipt; exact retries return this same object without re-dispatch. */
    AssistantControlReceipt: {
      status: "completed";
      actionId: string;
      instance: string;
      /** Server-owned repository identity, including core when configured. */
      repository?: string;
      action: "pause" | "resume" | "stop";
      /** The reused panel-action ledger row. */
      evidenceRef: string;
      result: (PauseResult) | (ResumeResult) | (StopResult);
    };
    /** A durable claim exists, but the side-effect outcome is not certified; retry never dispatches again. */
    AssistantControlUnknown: {
      status: "unknown";
      actionId: string;
      detail: string;
    };
    /** Read-only served contract. Writable filesystem metadata cannot prove cross-process or cross-host sharing. */
    AssistantControlCapability: {
      contract: "assistant-control-v2";
      bootSha: string;
      instance: string;
      repository: string;
      admission: "writable_unverified" | "uninitialized" | "unavailable";
      claimStore: "shared_root_configured_topology_unverified";
    };
    /** Nonterminal read-only lookup; completed actions return AssistantControlReceipt instead. */
    AssistantControlLookup: {
      status: "claimed_unknown" | "not_found" | "conflict" | "unavailable";
      actionId: string;
      detail?: string;
    };
    /** The verified actor's own admitted actions on this exact target that lack a verified completion receipt. Read-only evidence, never permission to retry. Only a cursor-less, complete answer with verifiedEmpty true certifies that nothing is pending; partial and unavailable answers never do. */
    AssistantActionDiscovery: {
      contract: "assistant-action-discovery-v1";
      source: {
        instance: string;
        repository: string | null;
        bootSha: string;
      };
      observedAt: string;
      completeness: "complete" | "partial" | "unavailable";
      limitations: ("legacy_claims_without_identity" | "unreadable_entries" | "oversized_entries" | "unsupported_entries" | "unverifiable_entries" | "corpus_changed" | "corpus_over_listing_bound" | "file_budget" | "byte_budget" | "time_budget" | "page_size" | "store_unavailable")[];
      pending: ({
        actionId: string;
        action: "pause" | "resume" | "stop";
        instance: string;
        repository: string | null;
        submittedAt: string;
        status: "claimed_unknown" | "receipt_unverified";
      })[];
      /** Opaque, bound to the verified actor and exact target; discloses no store path. */
      continuation: string | null;
      verifiedEmpty: boolean;
    };
    /** POST /v1/questions/answer's body -- an operator's answer to a QUESTION-contract entry (worker.ts's plan/questions.ndjson), addressed by the task it was raised on (v0 routing has no path params, src/lib/service.ts). */
    AnswerQuestionRequest: {
      taskId: string;
      answer: string;
    };
    AnswerQuestionResult: {
      ok: boolean;
      taskId: string;
      answer: string;
    };
    /** POST /v1/manual/approve's body -- check off a MANUAL-queue item (MASTER-PLAN §4): closes the named `escalation-manual`-labeled GitHub issue (src/lib/escalate.ts). */
    ApproveManualRequest: {
      taskId: string;
      issueUrl: string;
    };
    ApproveManualResult: {
      ok: boolean;
      taskId: string;
      issueUrl: string;
    };
    /** A bounded operator request to run the established repair or review command against one pull request in this daemon instance. The request is recorded for the daemon's next poll; this HTTP route never starts a worker itself. The route is LOW tier (W1-T4077), so no confirmation nonce precedes this body. */
    PrActionRequest: {
      action: "fix" | "review";
      prNumber: number;
    };
    /** Durable receipt only. `armed: true` means the selected daemon instance recorded the request; it does not claim that a worker has started or that the pull request is fixed. */
    PrActionResult: {
      armed: boolean;
      action: "fix" | "review";
      prNumber: number;
      requestedAt: string;
    };
    /** POST /v1/pr-actions' 409 body (src/lib/panel-actions.ts's `buildPrActionRoute`): the operator switched this action off on this daemon -- the marker `state/CONSOLE_PR_ACTION_OFF-<action>` exists (src/lib/fleet-control.ts's `isPrActionSwitchedOff`). Nothing was recorded but the `console.pr_action_switched_off` ledger row. A dedicated refusal rather than a member of the shared Error enum, which a consumer switches over exhaustively (packages/daemon-client-smoke). */
    PrActionSwitchedOff: {
      error: "switched_off";
      /** Names the switched-off action and the marker file that switched it off. */
      detail: string;
    };
    /** POST /v1/escalation/mark-handled's body (W1-T182) -- the NEEDS ME affordance an ESCALATION row (any class: BLOCKED/MANUAL/HARD_STOP/GRILL) actually supports, distinct from ApproveManualRequest's MANUAL-queue check-off: "approve" has no defined verb for an escalation. Closes the named `needs-human`-labeled GitHub issue (src/lib/escalate.ts); the name is deliberately "mark handled", not "approve" or "resolve" -- closing the issue does not, by itself, imply the underlying block is fixed. W1-T4677 requires a class and disposition so each class's acted-on precision can be measured; snoozedUntil is required only for snoozed_until. */
    MarkEscalationHandledRequest: {
      taskId: string;
      issueUrl: string;
      /** Escalation class used to group acted-on precision. */
      class: string;
      disposition: "acted" | "false_positive" | "duplicate" | "snoozed_until";
      /** Required exactly when disposition is snoozed_until. Must be an RFC 3339 UTC instant after the request time. */
      snoozedUntil?: string;
    };
    MarkEscalationHandledResult: {
      ok: boolean;
      taskId: string;
      issueUrl: string;
      class: string;
      disposition: "acted" | "false_positive" | "duplicate" | "snoozed_until";
      precision: number | null;
      tier: "issue" | "digest" | "board";
    };
    /** One `plan/feedback/<id>.yaml` entry (src/lib/feedback.ts's `FeedbackEntry` -- the §7B schema shape: capture -> triage -> gate). */
    FeedbackEntry: {
      id: string;
      ts: string;
      raw: string;
      attachments: (string)[];
      /** src/lib/feedback.ts's `FeedbackOrigin`: a human capture method, or one of the machine-origin shapes `isValidFeedbackOrigin` admits (`issue#<n>`, W1-T57; `alert#<source>-<id>`, W1-T56; `repair#<surface>`, W1-T905; `incident#<sha256>`, W1-T4385) naming the source that produced the entry. */
      origin: ("cli" | "ui" | "issue") | (string);
      /** The lifecycle (new -> grilling -> proposed -> accepted/rejected), plus `answered` (W1-T2278): the terminal arm a `grilling` entry reaches once a reply names it, the same write that sets `answered_by`. */
      status: "new" | "grilling" | "proposed" | "accepted" | "rejected" | "answered";
      /** W1-T2278 -- the `grilling` entry this entry answers, when captured through POST /v1/feedback's `replyTo`; null otherwise. */
      reply_to?: string | null;
      /** W1-T2278 -- the reverse edge of `reply_to`: the id of the entry that answered this one, set in the same write that moves it to `answered`; null or absent otherwise. */
      answered_by?: string | null;
      /** W1-T2496 -- the escalation thread this entry replies to, via POST /v1/escalation/reply; a different edge than `reply_to`. Null when none. */
      thread_id?: string | null;
      /** W1-T2302 -- the console-minted per-submission key a repeat of the same submit is recognised by. Null when none was supplied. */
      submission_key?: string | null;
      /** W1-T11104 -- an explicit console wording correction bound to one native conversation revision. Immutable once captured; absent on every other entry. Evidence for the weekly docket, never a reply or an authority grant. */
      console_correction?: {
        kind: "wording_correction";
        version: 1;
        symptom: "stale_read" | "unauthorized_read" | "missing_diagnosis" | "unit_or_time_zone" | "denominator" | "changed_recommendation" | "reply_failed" | "reply_duplicate" | "reply_lost" | "agent_ack_vs_work" | "archive_no_more_input" | "reopened_question" | "other";
        issue_url: string;
        repository: string;
        thread_id: string;
        intent_id: string;
        conversation_revision: string;
        source_revision: string;
        rendered_version: string;
        rendered_digest?: string | null;
        before: string;
        after: string;
        replay_case_ids: (string)[];
        context: "operator_reported";
      } | null;
      /** Set once `rmd triage` opens a proposal PR for this entry; null until then. */
      proposal_pr: string | null;
      /** W1-T313 -- src/lib/feedback.ts's `DecisionSummary`, the plain-language decision card generated once when the entry moves to `proposed`; null until then or on a summarizer failure. */
      summary?: {
        headline: string;
        what_happened: string;
        decision: string;
        options: ({
          label: string;
          consequence: string;
        })[];
      } | null;
      /** W1-T350 -- src/lib/feedback.ts's `FeedbackExpansion`, attached at capture from the console's preview; null when no preview ran. */
      expansion?: {
        claim: string;
        evidence: string;
        recon: (string)[];
        falsifying_check: string;
      } | null;
      /** W1-T397 -- present only when a home-repo pointer is configured and this checkout is not the home repo: whether the entry's upstream PR landed. */
      upstream?: {
        /** `owner/repo` of the configured home repo. */
        home: string;
        status: "landed" | "unreachable";
        pr_url?: string;
        error?: string;
      };
      /** GET /v1/feedback only (W1-T257): true when this `proposed` entry's proposal_pr merge state could not be read (GitHub outage) -- the row is kept, never dropped. Never written to plan/feedback/<id>.yaml; a read-time decoration only. */
      unverified?: boolean;
      /** GET /v1/feedback only (W1-T1257): true when every task this entry filed (`origin: feedback#<id>`) is credited MERGED -- the work the proposal produced has shipped, even though `status` still names a decision about the proposal itself. Derived fresh on every read, like `unverified` above; never written to plan/feedback/<id>.yaml and never auto-advances `status` -- whether a discharged entry should advance stays a human call. */
      discharged?: boolean;
      /** GET /v1/feedback only (W1-T1257): true when `discharged` could not be determined because the merged-set read failed or was truncated -- a partial read, never mistaken for "not discharged". Mutually exclusive with `discharged`; a read-time decoration only, exactly like `unverified`. */
      dischargeUndecidable?: boolean;
      /** GET /v1/feedback only (W1-T5524): `queued` while this entry's decision is staged under the state root for the daemon's landing sweep (W1-T5460) and not yet on origin/main; absent once the sweep drops the record. Read fresh from the queue on every request; never written to plan/feedback/<id>.yaml. While `queued`, `status` and `answered_by` are the queued record's, not the checkout's (W1-T5627), and `?status=` filters on them, so a decided entry no longer reads `proposed`. */
      landing?: "queued";
      /** GET /v1/feedback only (W1-T5524): true on every entry when the landing queue could not be read -- a failed read, never mistaken for "nothing queued". Mutually exclusive with `landing`; a read-time decoration only, exactly like `dischargeUndecidable`. */
      landingUnknown?: boolean;
    };
    /** GET /v1/feedback's body -- every captured feedback entry, oldest first. Served through the console read cache (src/lib/serve.ts's `boundConsoleReadRoute`), so `rmd serve` also splices in `staleness`; a cold or stalled cache answers `{entries: [], staleness}`. With `?limit=` or `?cursor=`, `entries` is one page and `page` says where the next one starts. */
    FeedbackInboxResult: {
      entries: (FeedbackEntry)[];
      page?: ReadPage;
      staleness?: ConsoleResponseStaleness;
    };
    /** One page of a list read (src/lib/read-page.ts). Pass `nextCursor` back as `?cursor=` for the next page; its absence means this page is the last. The cursor names the last item served and its position, so an item that leaves the list between two reads never restarts the walk. */
    ReadPage: {
      /** GET /v1/inbox only -- the lane this page is from. */
      section?: string;
      /** Items in the whole list at the time of this read. */
      total: number;
      limit: number;
      nextCursor?: string;
    };
    /** Every GET /v1/inbox lane's length, including the lanes a `?section=` read leaves out, so a badge or a tab count needs no second read. */
    InboxCounts: {
      ready: number;
      drafting: number;
      notReady: number;
      declined: number;
      fleet: number;
      /** W1-T8831 -- items the operator archived; counted here and in no other lane. */
      archived?: number;
      /** W1-T8831 -- items snoozed past the slow lane's last pass; counted here and in no other lane. */
      snoozed?: number;
      /** Items held by a keep decision while their observed state is unchanged. */
      kept?: number;
      needsYou: {
        ready: number;
        drafting: number;
        notReady: number;
        declined: number;
      };
    };
    /** GET /v1/inbox?section=<name>'s body: that one lane under its own key, exactly as the whole body carries it (`needsYou` an object of four lanes, every other section one page of an array), plus `counts` and, for a list section, `page`. */
    InboxSectionResult: {
      /** Completed maintained classification shared by sections, pages and the attention census; absent from older unqualified bodies. */
      snapshotKey?: string;
      planSource?: PlanSource;
      ready?: (InboxReadyItem)[];
      drafting?: (InboxDraftingItem)[];
      notReady?: (InboxNotReadyItem)[];
      declined?: (InboxDeclinedItem)[];
      fleet?: (InboxFleetItem)[];
      /** W1-T8831 -- items the operator archived (POST /v1/inbox/archive); each carries `archivedAt`. */
      archived?: (InboxViewItem)[];
      /** W1-T8831 -- items snoozed until later (POST /v1/inbox/snooze); each carries `snoozedUntil`. */
      snoozed?: (InboxViewItem)[];
      needsYou?: InboxNeedsYou;
      /** Items held by a keep decision; each carries keptAt and its original lane. */
      kept?: (InboxViewItem)[];
      counts: InboxCounts;
      page?: ReadPage;
      staleness?: ConsoleResponseStaleness;
      /** W1-T5897 -- under serve's slow lane, the `generatedAt` of the persisted classification this body was built from. */
      classifiedAt?: string;
    };
    /** POST /v1/feedback's body -- submit feedback from the panel (ALWAYS captured with origin: ui, never taken from this body). `replyTo`, if given, must name an existing entry parked `grilling` -- this is "answer a grill" v1 (src/lib/panel-graph.ts's header explains why): the answer is captured as a fresh feedback entry that re-enters triage, rather than a second, parallel answer-delivery primitive ahead of the still-unbuilt W1-T42 grill mechanics. */
    SubmitFeedbackRequest: {
      text: string;
      /** http(s) links ONLY -- a local file path would resolve against the daemon's own filesystem, not the operator's. */
      attachments?: (string)[];
      /** The `grilling` feedback id this submission answers, if any. */
      replyTo?: string;
      /** A repeat with the same key returns the entry it already made and files nothing new. */
      submissionKey?: string;
      /** The four sections that POST /v1/feedback/preview answered. */
      expansion?: {
        claim: string;
        evidence: string;
        recon: (string)[];
        falsifying_check: string;
      } | null;
    };
    SubmitFeedbackResult: {
      ok: boolean;
      entry: FeedbackEntry;
      /** W1-T5626: `queued` when this write's feedback record was staged under the state root for the daemon's landing sweep (W1-T5460) and is not yet on origin/main; absent when staging or its queue confirmation fails, with `landing_error` recorded in the `panel.feedback_submitted` ledger row (W1-T5731). */
      landing?: "queued";
    };
    ProductNote: {
      id: string;
      text: string;
      submittedAt: string;
      /** `built` means that every task the note led to is merged; it does not say that a release is live. `stuck` still retries, no sooner than `retryAt`. */
      state: "received" | "planning" | "stuck" | "question" | "covered" | "plan_change_open" | "closed" | "planned" | "built";
      detail?: string;
      retryAt?: string;
      prUrl?: string;
      issueUrl?: string;
      tasks?: (string)[];
    };
    ProductNotesResult: {
      repository: string;
      accepts: boolean;
      notes: (ProductNote)[];
    };
    SubmitProductNoteRequest: {
      /** At most 8192 bytes of UTF-8, with no NUL character. */
      text: string;
      submissionKey: string;
    };
    SubmitProductNoteResult: {
      ok: boolean;
      replayed: boolean;
      note: ProductNote;
    };
    /** One bounded activity, workstream, or authoritative artifact row. */
    OperatorActivityItem: {
      id: string;
      kind: "activity" | "workstream" | "artifact";
      summary: string;
      source: string;
      observedAt: string;
      freshness: "verified" | "stale" | "unavailable" | "unknown" | "not-collected";
      taskId?: string;
      repository?: string;
      state?: "active" | "blocked" | "queued" | "completed" | "unknown";
      reason?: string;
      href?: string;
    };
    /** GET /v1/operator-activity's bounded, source-labeled read projection. */
    OperatorActivityResult: {
      version: "operator-activity-v2";
      state: "verified" | "stale" | "unavailable" | "unknown" | "not-collected";
      source: string;
      observedAt: string;
      cursor?: string;
      items?: (OperatorActivityItem)[];
      truncated?: boolean;
      /** Present only when rows were cut; names each affected item kind. */
      truncatedKinds?: ("activity" | "workstream" | "artifact")[];
      reason?: string;
      detail?: string;
    };
    /** One run named on a task's ledger lines (src/lib/trace.ts's `TraceRun`). */
    TraceRun: {
      runId: string;
      verdict?: string;
      prUrl?: string;
      prState?: string;
      mergeSha?: string;
    };
    TraceTaskNode: {
      id: string;
      title: string;
      origin?: string;
      runs: (TraceRun)[];
    };
    TraceFeedbackNode: {
      id: string;
      raw: string;
      ts: string;
      origin: string;
      status: string;
      proposalPr?: string;
      proposalPrState?: string;
      proposalMergeSha?: string;
    };
    /** The plan->task->PR provenance chain the panel renders as a graph (src/lib/trace.ts's `TraceChain`, W1-T43): a feedback -> proposal PR -> task(s) -> run(s) -> PR(s) -> sha, entered either FORWARD (from a feedback id) or REVERSE (from a task id). */
    TraceChain: {
      direction: "forward" | "reverse";
      feedback?: TraceFeedbackNode;
      tasks: (TraceTaskNode)[];
    };
    /** GET /v1/trace's body -- the structured chain (for the graph render) plus the pre-rendered plain-text tree (`rmd trace`'s own output). */
    TraceResult: {
      chain: TraceChain;
      rendered: string;
    };
    /** A redacted external-effect reconciliation receipt; connector payloads never cross the daemon boundary. */
    ExternalActionResult: {
      version: "external-effect-v1";
      originatingActionId: string;
      originatingReceiptId: string;
      capabilityGrantId: string;
      connector: string;
      targetIdentity: string;
      requestedOperation: string;
      preconditionSnapshot: Record<string, never>;
      expectedPostconditions: ({
        path: string;
        /** JSON-compatible expected value; scalar values are preserved by the daemon even though the generated client represents this open object conservatively. */
        equals: Record<string, never>;
        description?: string;
      })[];
      observedState?: Record<string, never>;
      observation: {
        status: "fresh" | "stale" | "unavailable";
        observedAt?: string;
        ageMs?: number;
        maxAgeMs: number;
      };
      idempotencyKey: string;
      reconciliationState: "applied" | "refused" | "pending" | "partially-applied" | "drifted" | "stale" | "unobservable";
      partialSuccess?: {
        satisfied: (string)[];
        unsatisfied: (string)[];
      };
      retryPath: {
        kind: "none" | "retry" | "compensation";
        allowed: boolean;
        reason: string;
        attemptNumber?: number;
      };
      evidenceReference: string;
      safeToComplete: boolean;
      reason?: string;
    };
    /** Bounded read-only external-action-results-v1 projection. Unavailable source state is explicit and is never represented as a healthy empty list. */
    ExternalActionResultsEnvelope: {
      version: "external-action-results-v1";
      state: "verified" | "unavailable";
      source: string;
      generatedAt: string;
      cursor?: string;
      results?: (ExternalActionResult)[];
      truncated?: boolean;
      reason?: string;
      detail?: string;
    };
    /** POST /v1/feedback/decision's body -- accept or reject a `proposed` entry. */
    ProposalDecisionRequest: {
      id: string;
      decision: "accept" | "reject";
    };
    ProposalDecisionResult: {
      ok: boolean;
      id: string;
      status: string;
      proposalPr: string | null;
      /** W1-T5626: `queued` when this write's feedback record was staged under the state root for the daemon's landing sweep (W1-T5460) and is not yet on origin/main; absent when the record was not staged. */
      landing?: "queued";
    };
    OperatorAgentEvidence: {
      label: string;
      value: string;
      source: string;
      observedAt: string;
      freshness: "verified" | "stale" | "unavailable";
    };
    OperatorAgentProposal: {
      proposalId: string;
      repo: string;
      proposalText: string;
      confidence: number;
      reasoning: string;
      category: "optimize" | "fix" | "scale";
      status: "pending" | "accepted" | "rejected" | "expired";
      createdAt: string;
      expiresAt?: string;
      evidence: (OperatorAgentEvidence)[];
    };
    OperatorAgentHistory: {
      proposalId: string;
      repo: string;
      proposalText: string;
      confidence: number;
      reasoning: string;
      category: "optimize" | "fix" | "scale";
      status: "pending" | "accepted" | "rejected" | "expired";
      createdAt: string;
      expiresAt?: string;
      evidence: (OperatorAgentEvidence)[];
      decisionHistory: ({
        decision: "accepted" | "rejected" | "more-info";
        at: string;
        note?: string;
      })[];
      outcome?: {
        summary: string;
        helped?: boolean;
        observedAt: string;
        evidence?: (string)[];
      };
    };
    OperatorAgentProposalList: {
      proposals: (OperatorAgentHistory)[];
      source: "ledger";
      presentation?: OperatorAgentProposalPresentation;
    };
    ContextRetention: {
      policy: string;
      expiresAt: string;
    };
    ContextRevocation: {
      state: "active" | "revoked";
      revokedAt?: string;
      reason?: string;
    };
    /** Bounded context-item-v1 memory. Content is accepted only for the assistant's internal reader and is never returned by the metadata inventory route. */
    ContextItem: {
      version: "context-item-v1";
      contextId: string;
      source: string;
      principal: string;
      purpose: string;
      sensitivity: "low" | "moderate" | "high" | "restricted";
      authorityRef: string;
      observedAt: string;
      freshness: "fresh" | "stale" | "unavailable";
      retention: ContextRetention;
      visibility: "private" | "operator" | "shared";
      derivationLinks: (string)[];
      revocation: ContextRevocation;
      content: string;
    };
    ContextInventoryItem: {
      version: "context-item-v1";
      contextId: string;
      source: string;
      principal: string;
      purpose: string;
      sensitivity: "low" | "moderate" | "high" | "restricted";
      authorityRef: string;
      observedAt: string;
      freshness: "fresh" | "stale" | "unavailable";
      retention: ContextRetention;
      visibility: "private" | "operator" | "shared";
      derivationLinks: (string)[];
      revocation: ContextRevocation;
      availability: "available" | "stale" | "unavailable" | "revoked" | "deleted";
      deletionReceipt?: ContextReceipt;
    };
    ContextReceipt: {
      receiptId: string;
      contextId: string;
      operation: "revoke" | "delete";
      at: string;
      authorityRef: string;
      affectedDerivations: number;
    };
    ContextReceiptResult: {
      ok: true;
      existing: boolean;
      receipt: ContextReceipt;
    };
    ContextList: {
      items: (ContextInventoryItem)[];
      stale: (string)[];
      absent: boolean;
      source: "ledger";
      asOf: string;
    };
    ContextRegistration: {
      context: ContextItem;
    };
    ContextActionRequest: {
      contextId: string;
      authorityRef: string;
      reason?: string;
    };
    /** W1-T3893 self-service inventory — the same metadata-only shape as ContextList, scoped to exactly one principal. */
    ContextControlsInventoryList: {
      items: (ContextInventoryItem)[];
      count: number;
      absent: boolean;
      asOf: string;
    };
    /** A bounded, redacted export projection. `redactedContent` is a truncated, secret-scrubbed preview — never the raw context-item-v1 `content` field. */
    ContextExportItem: {
      contextId: string;
      source: string;
      principal: string;
      purpose: string;
      sensitivity: "low" | "moderate" | "high" | "restricted";
      authorityRef: string;
      observedAt: string;
      freshness: "fresh" | "stale" | "unavailable";
      retention: ContextRetention;
      visibility: "private" | "operator" | "shared";
      derivationLinks: (string)[];
      redactedContent: string;
    };
    /** `status: completed` is returned ONLY when every selected item, and everything it derives from, is "available" — an incomplete derivation chain, an absent match, or a request past the bounded item limit is `status: refused` with a `reason`, never a partial "completed". */
    ContextExportResult: {
      status: "completed" | "refused";
      exportId?: string;
      asOf?: string;
      items?: (ContextExportItem)[];
      reason?: "absent" | "incomplete_coverage" | "bounded_exceeded";
      detail?: string;
      incompleteContextIds?: (string)[];
    };
    /** What an operator-agent write answers -- `ok`, with the id and the new state of what it wrote. */
    OperatorAgentWriteResult: {
      ok: unknown;
    };
    /** A GET /v1/analytics body this contract names but does not describe field by field -- the full snapshot, or any `projectionVersion` other than benchmark-quality-v1 and routing-pool-v1. */
    OtherAnalyticsProjection: {
      version?: "ability-map-v1" | "console-signals-v1" | "console-v1" | "eval-card-v1" | "goals-v1" | "judge-calibration-v1" | "routing-daily-v1" | "usage-v1" | "usage-v2" | "work-integrity-v1";
    };
    OperatorAgentProposalRegistration: {
      proposal: OperatorAgentProposal;
    };
    OperatorAgentDecisionRequest: {
      proposalId: string;
      decision: "accepted" | "rejected" | "more-info";
      note?: string;
    };
    OperatorAgentOutcomeRequest: {
      proposalId: string;
      outcome: {
        summary: string;
        helped?: boolean;
        observedAt: string;
        evidence?: (string)[];
      };
    };
    OperatorAgentSettings: {
      enabled: boolean;
      confidenceThreshold: number;
    };
    /** Settings are durable per repository; the console must select the repository explicitly. */
    OperatorAgentSettingsScope: {
      kind: "repository";
      repository: string;
    };
    OperatorAgentSettingsRequest: {
      settings: OperatorAgentSettings;
      scope?: OperatorAgentSettingsScope;
    };
    OperatorAgentSettingsResult: {
      settings: OperatorAgentSettings;
      source: "ledger" | "default";
      scope?: OperatorAgentSettingsScope;
      updatedAt?: string;
    };
    /** W1-T3895 -- a learned preference belongs to one principal in one repository, optionally one surface. */
    OperatorPreferenceScope: {
      principalId: string;
      repository: string;
      surface?: string;
    };
    /** The whole effect vocabulary. None of these can grant a capability, raise a budget, lower an approval level, or suppress a refusal. */
    OperatorPreferenceEffect: {
      kind: "ordering" | "notification-style" | "clarification-wording";
      value: string;
    };
    OperatorPreferenceLifecycle: "proposed" | "accepted" | "rejected" | "corrected" | "opted_out" | "deleted" | "expired" | "unmeasurable";
    OperatorPreferenceReceiptSummary: {
      receiptId: string;
      action: "accept" | "reject" | "correct" | "opt-out" | "delete";
      lifecycle: OperatorPreferenceLifecycle;
      at: string;
    };
    /** The `preference-hypothesis-v1` projection of one ledgered `operator-preference-v1` record (src/lib/preference-policy.ts's `projectOperatorPreference`). Evidence is bounded decision references only; a deleted preference withholds its anchors and explanation. */
    OperatorPreferenceProjection: {
      version: "preference-hypothesis-v1";
      preferenceId: string;
      scope: OperatorPreferenceScope;
      effect: OperatorPreferenceEffect;
      evidence: {
        summary: string;
        sampleFloor: number;
        sampleSize: number;
        source: string;
        observedAt: string;
        freshness: "verified" | "stale";
        anchors?: (string)[];
      };
      /** `value` is 0 with `source` `insufficient` or `unmeasurable` when the evidence cannot measure the preference. */
      confidence: {
        value: number;
        source: string;
        sampleFloor: number;
      };
      freshness: "verified" | "stale";
      expiresAt: string;
      explanation: string;
      application: {
        state: "applied" | "shadow" | "not_applied";
        effect: string;
        nonAuthorityGuarantee: "presentation_only";
        reason: string;
      };
      lifecycle: OperatorPreferenceLifecycle;
      source: string;
      observedAt: string;
      /** The earlier hypothesis for the same scope and effect this one replaced. */
      supersedes?: string;
      receipts: (OperatorPreferenceReceiptSummary)[];
    };
    OperatorPreferenceList: {
      source: "ledger";
      stale: boolean;
      scope: OperatorPreferenceScope;
      preferences: (OperatorPreferenceProjection)[];
    };
    /** Scope and effect only. Evidence, confidence, and authority are never accepted from the caller. */
    OperatorPreferenceProposalRequest: {
      scope: OperatorPreferenceScope;
      effect: OperatorPreferenceEffect;
    };
    OperatorPreferenceProposalResult: {
      ok: boolean;
      existing: boolean;
      preference: OperatorPreferenceProjection;
    };
    /** One operator action on one preference. `correction` is required to correct. A note is ledgered only as present and a correction only as a digest; neither raw text is stored. */
    OperatorPreferenceActionRequest: {
      action?: "accept" | "reject" | "correct" | "opt-out" | "delete";
      preferenceId: string;
      scope: OperatorPreferenceScope;
      note?: string;
      correction?: string;
      /** Idempotency key -- a repeated requestId for the same action returns the original receipt. */
      requestId?: string;
    };
    /** The durable, linked receipt of one preference action. */
    OperatorPreferenceReceipt: {
      ok: boolean;
      receiptId: string;
      preferenceId: string;
      linkedTo: string;
      action: "accept" | "reject" | "correct" | "opt-out" | "delete";
      lifecycle: OperatorPreferenceLifecycle;
      previousLifecycle: OperatorPreferenceLifecycle;
      at: string;
      scope: OperatorPreferenceScope;
      requestId?: string;
      previousReceiptId?: string;
      hasNote?: boolean;
      correctionDigest?: string;
    };
    /** A refused preference action or proposal; nothing was recorded. */
    OperatorPreferenceRefusal: {
      error: "conflict" | "not_found";
      /** `not_found`, `scope_mismatch`, `already_deleted`, `opted_out`, `stale_evidence`, or `invalid_transition`. */
      code: string;
      detail: string;
    };
    /** W1-T3895 -- present only when GET /v1/operator-agent/proposals names a principal scope. The proposals were checked for authority and refusal first; accepted preferences only reordered the actionable ones. */
    OperatorAgentProposalPresentation: {
      scope: OperatorPreferenceScope;
      applied: (string)[];
      skipped: ({
        preferenceId: string;
        reason: string;
      })[];
      refusals: ({
        proposalId: string;
        code: string;
      })[];
      notificationStyle?: string;
      clarificationWording?: string;
    };
    OperatorAgentExperimentScope: {
      repo: string;
      taskType?: string;
      lane?: string;
      provider?: string;
      modelPolicy?: string;
      evidenceAnchors?: (string)[];
    };
    OperatorAgentExperimentBaseline: {
      metricName: string;
      value: number;
      unit: string;
      denominator: number;
      comparisonPopulation: string;
      windowStart: string;
      windowEnd: string;
      source: string;
      freshness: "verified" | "stale" | "unavailable";
    };
    OperatorAgentExperimentIntervention: {
      summary: string;
      plan: string;
      taskId?: string;
      prUrl?: string;
    };
    OperatorAgentExperimentRollback: {
      plan: string;
      reason: string;
      receipt?: string;
    };
    OperatorAgentExperiment: {
      version: "experiment-v1";
      experimentId: string;
      proposalId?: string;
      hypothesis: string;
      intervention: OperatorAgentExperimentIntervention;
      scope: OperatorAgentExperimentScope;
      baseline: OperatorAgentExperimentBaseline;
      rollback: OperatorAgentExperimentRollback;
      createdAt: string;
      state: "proposed";
    };
    OperatorAgentExperimentOutcome: {
      state: "observing" | "succeeded" | "neutral" | "regressed" | "unmeasurable";
      summary: string;
      observedAt: string;
      source?: string;
      freshness?: "verified" | "stale" | "unavailable";
      attribution?: "complete" | "missing" | "mixed";
      denominator?: number;
      comparisonPopulation?: string;
      metricName?: string;
      value?: number;
      reason?: string;
    };
    OperatorAgentExperimentHistory: {
      version: "experiment-v1";
      experimentId: string;
      proposalId?: string;
      hypothesis: string;
      intervention: OperatorAgentExperimentIntervention;
      scope: OperatorAgentExperimentScope;
      baseline: OperatorAgentExperimentBaseline;
      rollback: OperatorAgentExperimentRollback;
      createdAt: string;
      state: "proposed" | "approved" | "observing" | "succeeded" | "neutral" | "regressed" | "rolled_back" | "expired" | "unmeasurable" | "rejected";
      events: ({
        kind: "decision" | "outcome" | "rollback";
        at: string;
        decision?: "approved" | "rejected";
        outcome?: OperatorAgentExperimentOutcome;
        rollback?: OperatorAgentExperimentRollback;
        note?: string;
      })[];
      outcome?: OperatorAgentExperimentOutcome;
    };
    OperatorAgentExperimentList: {
      experiments: (OperatorAgentExperimentHistory)[];
      source: "ledger";
    };
    OperatorAgentExperimentRegistration: {
      experiment: OperatorAgentExperiment;
    };
    OperatorAgentExperimentDecisionRequest: {
      experimentId: string;
      decision: "approved" | "rejected";
      note?: string;
    };
    OperatorAgentExperimentOutcomeRequest: {
      experimentId: string;
      outcome: OperatorAgentExperimentOutcome;
    };
    OperatorAgentExperimentRollbackRequest: {
      experimentId: string;
      rollback: OperatorAgentExperimentRollback;
    };
    /** Names a flowId or experimentId AND a repo or instance; a record missing either half is refused `missing-scope`. */
    AutomationActionScope: {
      flowId?: string;
      experimentId?: string;
      repo?: string;
      instance?: string;
    };
    AutomationActionPrecondition: {
      id: string;
      /** The authoritative source an observation must come from. */
      source: string;
      description: string;
    };
    /** A reversible action names its plan; an irreversible one names the refusal path a rollback request takes instead. */
    AutomationActionRollback: {
      mode: "reversible" | "irreversible";
      plan?: string;
      refusal?: string;
    };
    /** An immutable automation-action-v1 record (src/lib/automation-action.ts's `validateAutomationAction`). Fields the contract does not name are dropped; a raw prompt, transcript, credential, model prose, or browser-owned measurement field -- or a credential-shaped value -- refuses the whole record. */
    AutomationAction: {
      version: "automation-action-v1";
      actionId: string;
      capability: string;
      summary: string;
      scope: AutomationActionScope;
      risk: "low" | "medium" | "high" | "production" | "financial" | "credential" | "destructive";
      preconditions: (AutomationActionPrecondition)[];
      freshness: {
        maxAgeSeconds: number;
      };
      idempotencyKey: string;
      createdAt: string;
      expiresAt: string;
      dryRun: boolean;
      approval: {
        /** high, production, financial, credential and destructive risk must declare human. */
        policy: "none" | "human";
      };
      rollback: AutomationActionRollback;
      /** The authoritative system of record whose receipt proves what happened. */
      receiptRef: string;
    };
    AutomationPreconditionObservation: {
      preconditionId: string;
      state: "satisfied" | "unsatisfied" | "unavailable";
      source: string;
      observedAt: string;
      reason?: string;
    };
    AutomationPreflightFinding: {
      outcome: "refused" | "stale" | "unknown" | "expired" | "in-progress";
      code: string;
      detail: string;
      preconditionId?: string;
      receiptId?: string;
    };
    AutomationPreflightResult: {
      version: "automation-action-v1";
      actionId: string;
      outcome: "ready" | "refused" | "stale" | "unknown" | "expired" | "in-progress";
      evaluatedAt: string;
      approval: "not-required" | "pending" | "approved" | "rejected";
      findings: (AutomationPreflightFinding)[];
    };
    /** One bounded, append-only receipt; completion and rollback link to what they follow via linkedReceiptId. */
    AutomationActionReceipt: {
      version: "automation-action-v1";
      receiptId: string;
      actionId: string;
      idempotencyKey: string;
      kind: "execution" | "completion" | "rollback";
      outcome: "in-progress" | "dry-run" | "refused" | "succeeded" | "failed" | "rolled_back";
      at: string;
      receiptRef: string;
      linkedReceiptId?: string;
      preflight?: "ready" | "refused" | "stale" | "unknown" | "expired" | "in-progress";
      /** A refusal's reason; on a completion, W1-T4657's evidence label -- `executor` when the action-catalogue-v1 executor wrote it, `self-reported` when a caller posted it. */
      code?: string;
      reason: string;
      evidenceRef?: string;
    };
    /** An immutable automation-trigger-v1 definition (`validateAutomationTriggerDefinition`). Its activation mode never changes after registration; pause/resume is registry state. A definition, like every trigger request, is a closed whitelist: a command, credential, raw prompt or model instruction is refused by name, and any unnamed field is refused. */
    AutomationTriggerDefinition: {
      version: "automation-trigger-v1";
      triggerId: string;
      /** A registered flow whose automation-action-v1 contract and capability grant already exist. */
      flowId: string;
      activation: {
        mode: "schedule" | "webhook" | "manual";
        /** Schedule only -- the cadence entry (W1-T2923) this trigger runs on. */
        scheduleId?: string;
        /** Schedule only -- an IANA timezone. */
        timezone?: string;
        /** Schedule only. A non-existent (spring-forward) wall time is skipped or shifted; an ambiguous (fall-back) wall time fires once, at its first occurrence. */
        dst?: "skip-gap" | "shift-gap";
        /** Webhook only -- the authenticated event (W1-T2568) this trigger accepts. */
        event?: string;
      };
      scope: {
        repo?: string;
        instance?: string;
      };
      /** The environment/policy profile, resolved at execution time, never at registration. */
      profileId: string;
      limits: {
        maxQueued: number;
        maxInFlight: number;
      };
      expirySeconds: number;
      staleAfterSeconds: number;
      /** Runs sharing this key share one in-flight bound; defaults to the triggerId. */
      concurrencyKey: string;
    };
    /** One append-only history entry. Nothing ever rewrites an earlier event. */
    AutomationTriggerRunEvent: {
      kind: "queued" | "refused" | "start-refused" | "started" | "heartbeat" | "success" | "failed" | "expired" | "cancelled";
      at: string;
      code?: string;
      reason: string;
      /** The linked automation-action-v1 completion receipt. */
      receiptId?: string;
      profile?: {
        profileId: string;
        revision: string;
      };
    };
    /** One bounded run as read now. `stale` (in progress with no observation inside the trigger's staleAfterSeconds) and `unknown` (the latest observation is dated after this read) are derived at read time; every other state is the run's latest stored event. A manual replay is a NEW run linked by `replayOf`; the original is never modified. */
    AutomationTriggerRun: {
      version: "automation-trigger-v1";
      runId: string;
      triggerId: string;
      flowId: string;
      /** The flow's automation-action-v1 contract; executing it still passes that contract's preflight and approval gate. */
      actionId: string;
      approvalPolicy: "none" | "human";
      activationMode: "schedule" | "webhook" | "manual";
      source: "schedule" | "webhook" | "manual";
      scope: {
        repo?: string;
        instance?: string;
      };
      timezonePolicy?: {
        timezone: string;
        dst: "skip-gap" | "shift-gap";
      };
      profileId: string;
      resolvedProfile?: {
        profileId: string;
        revision: string;
      };
      idempotencyKey: string;
      deliveryId?: string;
      scheduledFor?: string;
      /** Manual only -- the verified request identity, never a body field. */
      requestedBy?: string;
      requestedAt: string;
      expiresAt: string;
      concurrencyKey: string;
      replayOf?: string;
      state: AutomationTriggerRunState;
      code?: string;
      reason: string;
      observedAt: string;
      freshness: {
        ageSeconds: number;
        status: "fresh" | "stale" | "unknown";
      };
      receiptId?: string;
      events: (AutomationTriggerRunEvent)[];
    };
    /** The bounded run-history states of automation-trigger-v1. */
    AutomationTriggerRunState: "refused" | "queued" | "in-progress" | "success" | "failed" | "expired" | "cancelled" | "stale" | "unknown";
    AutomationTriggerHistory: {
      version: "automation-trigger-v1";
      generatedAt: string;
      triggers: ({
        trigger: AutomationTriggerDefinition;
        state: "active" | "paused";
        reason: string;
        changedAt: string;
        /** The trigger's external source as last observed; `unknown` when never observed, never a quiet success. */
        source: {
          status: "available" | "unavailable" | "unknown";
          observedAt?: string;
          reason: string;
        };
        queued: number;
        /** In-progress and stale runs -- running work stays visible on a paused trigger. */
        inFlight: number;
      })[];
      /** Newest first. */
      runs: (AutomationTriggerRun)[];
    };
    /** `submitAutomationTrigger`'s answer. `queued` admitted a new run; `duplicate` returns the run a repeated idempotency key or delivery id already started; `refused` names its code (e.g. unregistered-trigger, source-not-permitted, trigger-paused, request-expired, queue-full, history-full, journal-unavailable) and, against a known trigger, the refused run recorded in history. */
    AutomationTriggerSubmission: {
      outcome: "queued" | "duplicate" | "refused";
      run?: AutomationTriggerRun;
      code?: string;
      reason?: string;
      field?: string;
    };
    AutomationTriggerRunRequest: {
      triggerId: string;
      idempotencyKey: string;
    };
    AutomationTriggerActivationRequest: {
      triggerId: string;
      state: "active" | "paused";
      reason?: string;
    };
    AutomationTriggerReplayRequest: {
      runId: string;
      idempotencyKey: string;
    };
    OperatorAgentActionHistory: {
      action: AutomationAction;
      state: "registered" | "approved" | "rejected" | "in-progress" | "succeeded" | "failed" | "rolled_back" | "expired";
      approval: "not-required" | "pending" | "approved" | "rejected";
      decision?: {
        decision: "approved" | "rejected";
        decidedBy: string;
        decidedAt: string;
      };
      receipts: (AutomationActionReceipt)[];
    };
    OperatorAgentActionList: {
      version: "automation-action-v1";
      actions: (OperatorAgentActionHistory)[];
      source: "ledger";
    };
    OperatorAgentActionRegistration: {
      action: AutomationAction;
    };
    OperatorAgentActionDecisionRequest: {
      actionId: string;
      decision: "approved" | "rejected";
    };
    OperatorAgentActionObservationRequest: {
      actionId: string;
      observations?: (AutomationPreconditionObservation)[];
      /** Execute only; a dry run evaluates preflight and records a dry-run receipt without admitting anything. */
      dryRun?: boolean;
      /** W1-T3878 -- the delegation-profile-v1 this request acts under. Its eligibility (missing, revoked, stale, expired, unapproved, over budget, out of scope, unlinked, capability, risk ceiling, human gate) enters preflight as refused findings named `delegation-*`. */
      delegationId?: string;
      /** W1-T3878 -- the cost an admission under `delegationId` charges against that profile's cost budget. */
      estimatedCostUsd?: number;
    };
    OperatorAgentActionCompletionRequest: {
      actionId: string;
      admissionReceiptId: string;
      outcome: "succeeded" | "failed";
      /** Required for succeeded -- success is claimed only with the evidence that proves it. */
      evidenceRef?: string;
      reason?: string;
    };
    OperatorAgentActionRollbackRequest: {
      actionId: string;
      reason: string;
      evidenceRef: string;
    };
    OperatorAgentActionPreflightResponse: {
      preflight: AutomationPreflightResult;
    };
    /** An engine step's disposition and the receipt it decided. `reused` returns the EXISTING receipt for a duplicate idempotency key, completion, or rollback, and appends nothing. */
    OperatorAgentActionStepResult: {
      ok: boolean;
      disposition: "admitted" | "dry-run" | "refused" | "reused" | "completed" | "rolled_back";
      receipt: AutomationActionReceipt;
      preflight?: AutomationPreflightResult;
      admission?: AutomationActionReceipt;
      /** W1-T4657 -- the catalogue executor's own ledger row, which the completion's evidenceRef cites. */
      executor?: {
        step: string;
        ts: string;
        run_id: string;
      };
    };
    DelegationProfileScope: ({
      kind: "repository";
      repository: string;
    }) | ({
      kind: "instance";
      instanceId: string;
    });
    /** The action or flow this delegation governs; at least one is required. */
    DelegationProfileLink: {
      flowId?: string;
      actionId?: string;
    };
    DelegationProfileBudget: {
      costUsd: number;
      /** Counted from the operator's acceptance. */
      durationMinutes: number;
    };
    /** What an issuer supplies (src/lib/delegation-profile.ts's `buildDelegationProfile`). version, revision, createdAt (the server clock) and revocationRef are set by core. A raw prompt, transcript, credential, browser-owned measurement, or a model-confidence / prior-approval / UI-state field anywhere refuses the whole record by name. */
    DelegationProfileInput: {
      delegationId: string;
      principal: string;
      purpose: string;
      link: DelegationProfileLink;
      scope: DelegationProfileScope;
      dataClasses: (string)[];
      capabilities: (string)[];
      capabilitySummary: string;
      /** The highest risk an action under this profile may declare. */
      riskTier: "low" | "medium" | "high" | "production" | "financial" | "credential" | "destructive";
      budget: DelegationProfileBudget;
      notification: "silent" | "on-refusal" | "on-every-action";
      approvalLevel: "profile" | "each-action";
      humanDecision: string;
      fallbackOwner: string;
      /** After createdAt and within 90 days of it. */
      expiresAt: string;
    };
    DelegationProfileReceipt: {
      kind: "accept" | "revoke" | "replace";
      at: string;
      note?: string;
    };
    /** One profile with its derived state. `riskTier` is the console's four-tier vocabulary (every critical tier reads `critical`); `actionRiskCeiling` is core's own tier. `lifecycleState` answers "may it act at all" and is never folded with `freshness`; `revocation` is present whenever the ledger carries it, including a superseded profile naming its replacement. */
    DelegationProfileView: {
      version: "delegation-profile-v1";
      delegationId: string;
      revision: number;
      replaces?: string;
      principal: string;
      purpose: string;
      link: DelegationProfileLink;
      scope: DelegationProfileScope;
      dataClasses: (string)[];
      capabilities: (string)[];
      capabilitySummary: string;
      riskTier: "low" | "medium" | "high" | "critical";
      actionRiskCeiling: "low" | "medium" | "high" | "production" | "financial" | "credential" | "destructive";
      budget: DelegationProfileBudget;
      notification: "silent" | "on-refusal" | "on-every-action";
      approvalLevel: "profile" | "each-action";
      humanDecision: string;
      fallbackOwner: string;
      createdAt: string;
      expiresAt: string;
      revocationRef: string;
      approval: {
        state: "pending" | "approved" | "denied";
        decidedAt?: string;
      };
      lifecycleState: "active" | "expired" | "revoked";
      status: "pending" | "active" | "denied" | "revoked" | "superseded" | "expired";
      revocation?: {
        reason?: string;
        revokedAt?: string;
      };
      supersededBy?: string;
      pendingReplacement?: string;
      spentCostUsd: number;
      receipts: (DelegationProfileReceipt)[];
      observedAt: string;
      freshness: "verified";
    };
    DelegationProfileList: {
      version: "delegation-profile-v1";
      profiles: (DelegationProfileView)[];
      source: "ledger";
    };
    DelegationProfileIssueRequest: {
      profile: DelegationProfileInput;
    };
    DelegationProfileIssueResult: {
      ok: boolean;
      profile: DelegationProfileView;
    };
    DelegationDecisionRequest: {
      delegationId: string;
      decision: "accepted" | "revoked";
      note?: string;
    };
    DelegationDecisionResult: {
      ok: boolean;
      delegationId: string;
      decision: "accepted" | "revoked";
      decidedBy: string;
      at: string;
      lifecycleState: "active" | "expired" | "revoked";
      approval: "pending" | "approved" | "denied";
    };
    DelegationReplaceRequest: {
      delegationId: string;
      note?: string;
      /** Any DelegationProfileInput field except the identity fields (delegationId, principal, link, scope), which refuse `immutable-field`. Unnamed fields carry over; expiresAt defaults to the predecessor's lifetime from now. */
      changes?: Record<string, never>;
    };
    DelegationReplaceResult: {
      ok: boolean;
      /** The profile being replaced; unchanged, and authoritative until the replacement is accepted. */
      delegationId: string;
      replacementId: string;
      at: string;
      /** The REPLACED profile's lifecycle, which the replacement does not change. */
      lifecycleState: "active" | "expired" | "revoked";
      profile: DelegationProfileView;
    };
    IntentPlanStepInput: {
      capability: string;
      summary: string;
      risk: "low" | "medium" | "high" | "production" | "financial" | "credential" | "destructive";
      preconditions: (Record<string, never>)[];
      freshness: Record<string, never>;
      dryRun: boolean;
      rollback: Record<string, never>;
      receiptRef: string;
      estimatedCostUsd?: number;
    };
    IntentPlanProposeRequest: {
      goal: string;
      constraints?: (string)[];
      facts?: (Record<string, never>)[];
      questions?: (Record<string, never>)[];
      steps?: (IntentPlanStepInput)[];
      scope?: Record<string, never>;
      delegationId?: string;
      budget?: Record<string, never>;
      freshness?: Record<string, never>;
      expiresInMinutes?: number;
      idempotencyKey?: string;
    };
    IntentPlanUnknown: {
      id: string;
      question: string;
    };
    IntentPlanReceiptEntry: {
      kind: "propose" | "clarify" | "confirm" | "undo";
      at: string;
      issuer?: string;
      note?: string;
    };
    IntentPlanConsequence: {
      classes: ("financial" | "irreversible")[];
      summary: string;
      budgetUsd?: number;
      ceilingUsd?: number;
    };
    IntentPlanExecution: {
      state: "not-requested" | "awaiting-receipt" | "in-progress" | "succeeded" | "failed" | "refused" | "expired" | "rolled-back" | "partially-rolled-back" | "unknown";
      actions: (Record<string, never>)[];
    };
    IntentPlanView: {
      planId: string;
      goal: string;
      constraints: (string)[];
      unknowns: (IntentPlanUnknown)[];
      scope: {
        /** The resolved repository, `(instance scope)`, or `(unresolved)` while the scope question is open. */
        repository: string;
        instanceId?: string;
      };
      consequence: IntentPlanConsequence;
      freshness: "verified" | "stale" | "unavailable";
      nextDecision: "answer_clarification" | "confirm" | "undo" | "none";
      observedAt: string;
      receipts: (IntentPlanReceiptEntry)[];
      source: string;
      version: "intent-plan-v1";
      status: "draft" | "confirmed" | "withdrawn";
      /** The immutable intent-plan-v1 envelope -- outcome, constraints, facts and sources, questions, steps, scope, consequence, budget, approval, expiry, idempotency key, and undo paths. */
      plan: Record<string, never>;
      /** Non-operative (`operative` is always false); `state` is ready or the first blocking state by precedence, with every finding kept. */
      preview: Record<string, never>;
      confirmation: Record<string, never>;
      execution: IntentPlanExecution;
      events: (Record<string, never>)[];
    };
    IntentPlanList: {
      version: "intent-plan-v1";
      state: "verified";
      intentPlans: (IntentPlanView)[];
      source: "ledger";
    };
    /** IntentPlanView flattened (this generator's subset has no allOf) plus `ok` and `existing`. */
    IntentPlanProposeResult: {
      ok: boolean;
      existing: boolean;
      planId: string;
      goal: string;
      constraints: (string)[];
      unknowns: (IntentPlanUnknown)[];
      scope: Record<string, never>;
      consequence: IntentPlanConsequence;
      freshness: "verified" | "stale" | "unavailable";
      nextDecision: "answer_clarification" | "confirm" | "undo" | "none";
      observedAt: string;
      receipts: (IntentPlanReceiptEntry)[];
      source: string;
      status?: "draft" | "confirmed" | "withdrawn";
      plan?: Record<string, never>;
      preview?: Record<string, never>;
      execution?: IntentPlanExecution;
    };
    IntentPlanDecisionRequest: {
      planId: string;
      action: "clarify" | "confirm" | "undo";
      /** clarify only. */
      questionId?: string;
      /** clarify only. */
      answer?: string;
      /** confirm only; when present it must be true. */
      confirm?: boolean;
      /** confirm and undo only. */
      note?: string;
    };
    IntentPlanDecisionResult: {
      ok: boolean;
      planId: string;
      action: "clarify" | "confirm" | "undo";
      disposition: "recorded" | "confirmed" | "withdrawn" | "requested" | "reused";
      at: string;
      event: Record<string, never>;
      plan: IntentPlanView;
    };
    IntentPlanDecisionRefusal: {
      ok: boolean;
      error: "conflict";
      planId: string;
      action: string;
      code: string;
      detail: string;
      /** Present when the refusal itself was recorded (an undo refusal). */
      at?: string;
      event?: Record<string, never>;
    };
    PromotionScope: {
      repo: string;
      /** The unit canary exposure is serialized against; at most one active promotion may hold a given (repo, policyScope) pair. */
      policyScope: string;
      taskType?: string;
      lane?: string;
    };
    PromotionGuardMetric: {
      metricName: string;
      unit: string;
      direction: "max" | "min";
      abortThreshold: number;
    };
    PromotionRollback: {
      plan: string;
      reason: string;
      receipt?: string;
    };
    PromotionRecord: {
      version: "experiment-promotion-v1";
      promotionId: string;
      /** Links to the experiment-v1 record (W1-T3853) this promotion progresses. */
      experimentId?: string;
      candidate: string;
      baseline: string;
      scope: PromotionScope;
      comparisonPopulation: string;
      denominatorFloor: number;
      observationWindow: {
        start: string;
        end: string;
      };
      guardMetrics: (PromotionGuardMetric)[];
      /** The bounded maximum fraction of traffic the canary may take. */
      maxExposure: number;
      owner: string;
      expiresAt: string;
      rollback: PromotionRollback;
      createdAt: string;
      state: "proposed";
    };
    /** The bounded per-case receipt submitted and persisted: whether the candidate and baseline agreed. The raw candidate/baseline outputs replayPromotion() computes are not part of the durable wire contract -- they may be arbitrarily large or unbounded -- so only the comparison result is recorded. */
    PromotionReplayResult: {
      caseId: string;
      matched: boolean;
    };
    PromotionReplaySummary: {
      version: "experiment-promotion-v1";
      corpusSize: number;
      matched: number;
      mismatched: number;
      deterministic: boolean;
      sideEffectFree: true;
      results: (PromotionReplayResult)[];
    };
    PromotionGuardObservation: {
      metricName: string;
      value: number;
      denominator: number;
      freshness: "verified" | "stale" | "unavailable";
      comparisonPopulation: string;
      observedAt: string;
    };
    PromotionGuardEvaluation: {
      state: "ready" | "unmeasurable" | "regressed";
      reasons: (string)[];
      breachedMetrics: (string)[];
    };
    /** One control case (W1-T3882): a `positive` control proves the corpus is visible (a known-good case the candidate must pass); a `negative` control proves a restraint failure is detectable (a known-bad case the candidate must flag, never pass silently). */
    AssistantTrustControlResult: {
      caseId: string;
      metricName: "proactivity_precision" | "dropped_thread_recovery" | "clarification_burden" | "intervention_rate" | "unauthorized_side_effect_rate" | "stale_context_use" | "receipt_completeness" | "rollback_success" | "time_to_human_attention";
      controlType: "positive" | "negative";
      expectedOutcome: "pass" | "flagged";
      observedOutcome: "pass" | "flagged";
    };
    /** Restraint and recovery evidence (W1-T3882) that gates a promotion above the base guardrail evaluation: any unauthorized side effect, stale-context use, incomplete receipt, or failed rollback blocks promotion outright. */
    AssistantTrustEvidence: {
      unauthorizedSideEffects: number;
      staleContextUses: number;
      receiptsComplete: boolean;
      rollbackAttempted: boolean;
      rollbackSucceeded: boolean;
    };
    /** Raw material an evaluation MIGHT be handed — never persisted or trained on. Only bounded counts and a secret-scrubbed, length-capped note ever leave this boundary; see `AssistantTrustEvaluation.evidence`. */
    RawAssistantTrustContext: {
      prompts?: (string)[];
      transcripts?: (string)[];
      credentials?: (string)[];
      note?: string;
    };
    RedactedAssistantTrustEvidence: {
      promptCount: number;
      transcriptCount: number;
      credentialCount: number;
      note: string;
      redacted: true;
    };
    /** The evaluation layer above `PromotionGuardEvaluation` (W1-T3882): a candidate may reach `ready` only when replay was deterministic and side-effect-free, the corpus carried working positive and negative controls, and no unauthorized side effect, stale-context use, incomplete receipt, or failed rollback was observed. */
    AssistantTrustEvaluation: {
      state: "ready" | "unmeasurable" | "blocked";
      reasons: (string)[];
      evidence: RedactedAssistantTrustEvidence;
    };
    OperatorAgentPromotionHistory: {
      version: "experiment-promotion-v1";
      promotionId: string;
      experimentId?: string;
      candidate: string;
      baseline: string;
      scope: PromotionScope;
      comparisonPopulation: string;
      denominatorFloor: number;
      observationWindow: {
        start: string;
        end: string;
      };
      guardMetrics: (PromotionGuardMetric)[];
      maxExposure: number;
      owner: string;
      expiresAt: string;
      rollback: PromotionRollback;
      createdAt: string;
      state: "proposed" | "replayed" | "approved" | "shadow" | "canary" | "observing" | "promoted" | "neutral" | "regressed" | "rolled_back" | "expired" | "unmeasurable";
      events: ({
        kind: "replay" | "decision" | "advance" | "rollback";
        at: string;
        state: string;
        replay?: PromotionReplaySummary;
        decision?: "approved";
        advance?: {
          target: "shadow" | "canary" | "observing" | "promoted";
          guard: PromotionGuardEvaluation;
          exposure?: number;
          assistantTrust?: AssistantTrustEvaluation;
        };
        rollback?: PromotionRollback;
        note?: string;
      })[];
    };
    OperatorAgentPromotionList: {
      promotions: (OperatorAgentPromotionHistory)[];
      source: "ledger";
    };
    OperatorAgentPromotionRegistration: {
      promotion: PromotionRecord;
    };
    OperatorAgentPromotionReplayRequest: {
      promotionId: string;
      replay: PromotionReplaySummary;
    };
    OperatorAgentPromotionDecisionRequest: {
      promotionId: string;
      decision: "approved";
      note?: string;
    };
    OperatorAgentPromotionAdvanceRequest: {
      promotionId: string;
      target: "shadow" | "canary" | "observing" | "promoted";
      observations?: (PromotionGuardObservation)[];
      exposure?: number;
      /** Optional assistant-trust evidence (W1-T3882). Its absence preserves the pre-W1-T3882 base-guardrail-only advance behaviour exactly; when present, the response carries an `assistantTrust` evaluation and a `blocked`/`unmeasurable` result can demote an otherwise-ready advance to `regressed`/`unmeasurable`. */
      assistantTrust?: {
        controls: (AssistantTrustControlResult)[];
        evidence: AssistantTrustEvidence;
        rawContext?: RawAssistantTrustContext;
      };
    };
    OperatorAgentPromotionRollbackRequest: {
      promotionId: string;
      rollback: PromotionRollback;
    };
    OperatorAgentConsequenceAction: {
      id?: string;
      consequenceClass: "reversible" | "disruptive" | "irreversible" | "financial";
      target: {
        identity: string;
        source: "trusted" | "external";
        ambiguous?: boolean;
      };
      scope?: {
        repo?: string;
        instance?: string;
      };
      evidence?: ({
        label: string;
        observedAt: string;
        maxAgeSeconds: number;
      })[];
      financial?: {
        amount?: number;
        currency?: string;
        perActionCeiling?: number;
        aggregateCeiling?: number;
        aggregateSpentBefore?: number;
        quoteExpiresAt?: string;
        coolingOffSeconds?: number;
        coolingOffStartedAt?: string;
      };
      irreversible?: {
        affectedResource?: string;
        recoveryAvailable?: boolean;
        recoveryStatement?: string;
        rollbackUnavailableReason?: string;
        confirmationNonce?: string;
        confirmationExpiresAt?: string;
      };
      requiredApprovers: number;
      approvals?: ({
        approverId: string;
        approvedAt: string;
        source: "trusted" | "external";
      })[];
      capabilityGrant?: {
        grantId: string;
      };
    };
    OperatorAgentConsequencePreflightRequest: {
      action: OperatorAgentConsequenceAction;
    };
    /** One recorded decision on a pending consequence (src/lib/operator-agent.ts's `ConsequenceDecisionReceipt`). */
    OperatorAgentConsequenceReceipt: {
      kind: "approve" | "refuse";
      at: string;
      /** The deciding credential's actor id, when the ledger row recorded one. */
      issuer?: string;
      /** The decision's reason. A refusal with no operator reason carries "operator refused this consequence". */
      note?: string;
    };
    /** consequence-v1 as the console's `normalizedConsequenceRecord` validates it (src/lib/operator-agent.ts's `PendingConsequenceRecord`), projected from the approval the consequence preflight persisted on its ledger row. */
    OperatorAgentPendingConsequence: {
      /** The preflighted action's id. */
      consequenceId: string;
      classes: ("financial" | "irreversible")[];
      /** The action's target identity, never truncated -- a longer one is not listed at all. */
      target: string;
      amountUsd?: number;
      currency?: string;
      /** The per-action financial ceiling. */
      ceilingUsd?: number;
      coolingOffMs?: number;
      coolingOffUntil?: string;
      /** The earlier of the quote expiry and the irreversible confirmation expiry. */
      expiresAt: string;
      approverRequired: boolean;
      recoveryStatement: string;
      /** `stale` once the earliest evidence item's freshness window has passed. */
      freshness: "verified" | "stale";
      /** When the preflight row that made this consequence pending was written. */
      observedAt: string;
      /** Empty, or the one refusal recorded since that preflight row. */
      receipts: (OperatorAgentConsequenceReceipt)[];
      source: "rmd:core:/v1/operator-agent/consequences";
    };
    /** GET /v1/operator-agent/consequences's body (src/lib/operator-agent.ts's `PendingConsequenceRead`). */
    OperatorAgentPendingConsequenceRead: {
      state: "verified";
      /** Newest `observedAt` first, at most `max` records. */
      consequences: (OperatorAgentPendingConsequence)[];
      source: "ledger";
      generatedAt: string;
      /** The per-read cap (MAX_PENDING_CONSEQUENCES, 100). */
      max: number;
      /** Every pending consequence, before the cap. */
      total: number;
      truncated: boolean;
      /** Pending preflight rows written before W1-T4104 carried no approval projection -- counted, never listed. */
      unprojected: number;
    };
    /** A write verb on GET /v1/operator-agent/consequences, refused by name. */
    OperatorAgentConsequencesReadOnlyRefusal: {
      error: "read_only";
      method: "POST" | "PUT" | "PATCH" | "DELETE";
      path: "/v1/operator-agent/consequences";
      detail: string;
      allow: ("GET")[];
    };
    /** src/lib/operator-agent.ts's `validateConsequenceDecisionInput`. `note` is the console's earlier name for `reason` and is accepted as an alias; sending both is a 400. */
    OperatorAgentConsequenceDecisionRequest: {
      consequenceId: string;
      decision: "approve" | "refuse";
      reason?: string;
      note?: string;
    };
    OperatorAgentConsequenceDecisionResult: {
      ok: true;
      consequenceId: string;
      decision: "approve" | "refuse";
      at: string;
      receipt: OperatorAgentConsequenceReceipt;
    };
    /** A consequence decision refused because the consequence is not (or no longer) pending; nothing is recorded. */
    OperatorAgentConsequenceDecisionRefusal: {
      error: "not_found" | "expired_consequence" | "consequence_not_pending";
      consequenceId: string;
      detail: string;
    };
    /** A bound `emergency-stop-v1` stop (src/lib/emergency-control.ts's `EmergencyStop`). */
    EmergencyStop: {
      schema: "emergency-stop-v1";
      id: string;
      scope: "fleet" | "repository" | "instance" | "principal";
      /** Present for every scope but `fleet`, which is total by definition. */
      scopeTarget?: string;
      reason: string;
      issuedBy: string;
      issuedAt: string;
      clearPolicy: "expires" | "explicit-clear-required";
      /** Present only when `clearPolicy` is `expires`. */
      expiresAt?: string;
      /** The capabilities this stop blocks: an allowlist, or the literal string "*" (the default), which blocks every capability (the code's `string[] | "*"`). */
      affectedCapabilities: ((string)[]) | ("*");
      /** The delegation classes this stop blocks: an allowlist, or the literal string "*" (the default), which blocks every class (the code's `string[] | "*"`). */
      affectedDelegationClasses: ((string)[]) | ("*");
      /** The incident record this stop is accountable to; every receipt of its lifecycle links back to it. */
      incidentReceiptId: string;
    };
    /** One bounded, attributable receipt of an emergency stop's lifecycle (src/lib/emergency-control.ts's `EmergencyReceipt`). */
    EmergencyReceipt: {
      receiptId: string;
      stopId: string;
      /** Always the stop's own `incidentReceiptId`. */
      parentReceiptId: string;
      kind: "stop" | "refusal" | "cancellation" | "clear";
      /** `issued` for a stop, the refused action kind for a refusal, `cleared` or the clear refusal code for a clear. */
      outcome: string;
      decidedAt: string;
      /** Capped at 240 characters plus a trailing ellipsis. */
      reason: string;
    };
    /** src/lib/operator-agent.ts's `validateEmergencyStopIssue`, then `createEmergencyStop`'s issuance rules. `affectedCapabilities`/`affectedDelegationClasses` default to "*" when omitted and may be sent as the literal string "*" -- the OpenAPI subset types only their array arm. `issuedAt` is stamped by the daemon. */
    EmergencyStopIssueRequest: {
      /** Defaults to `estop-<uuid>`. */
      id?: string;
      scope: "fleet" | "repository" | "instance" | "principal";
      /** Required for every scope but `fleet`; refused on `fleet`. */
      scopeTarget?: string;
      reason: string;
      issuedBy: string;
      clearPolicy: "expires" | "explicit-clear-required";
      /** Required for `expires`; refused for `explicit-clear-required`. */
      expiresAt?: string;
      affectedCapabilities?: (string)[];
      affectedDelegationClasses?: (string)[];
      incidentReceiptId: string;
    };
    EmergencyStopIssueResult: {
      ok: true;
      stop: EmergencyStop;
      receipt: EmergencyReceipt;
    };
    /** src/lib/operator-agent.ts's `validateEmergencyStopClear`. Clearing succeeds only with a `healthy` health read whose `checkedAt` is no more than five minutes old and `complete` revocation coverage; anything else is a 409 refusal, not a 400. */
    EmergencyStopClearRequest: {
      stopId: string;
      /** An explicit human sign-off -- never inferred from a prior approval. */
      confirmation: {
        confirmedBy: string;
        confirmedAt: string;
      };
      /** A fresh, authoritative health/preflight read. */
      health: {
        source: string;
        status: "healthy" | "degraded" | "unavailable";
        checkedAt: string;
      };
      revocation: {
        coverage: "complete" | "partial" | "unavailable";
      };
    };
    EmergencyStopClearResult: {
      ok: true;
      receipt: EmergencyReceipt;
    };
    EmergencyStopClearRefusal: {
      ok: false;
      code: "already-cleared" | "confirmation-required" | "health-stale" | "health-not-healthy" | "revocation-source-partial" | "revocation-source-unavailable";
      receipt: EmergencyReceipt;
    };
    EmergencyStopStatusResult: {
      active: (EmergencyStop)[];
      source: "ledger";
    };
    /** An action refused because an active emergency stop covers it; the receipt's `stopId` names the stop. */
    EmergencyStopAdmissionRefusal: {
      ok: false;
      error: "emergency_stop_active";
      code: "emergency-stop-active";
      receipt: EmergencyReceipt;
    };
    /** src/lib/operator-agent.ts's `validateDelegationHandoff`, then src/lib/automation-action.ts's `createDelegationEnvelope` (which also refuses a `sender` equal to the `recipient`). The recipient's acceptance may only narrow the envelope's capabilities; `humanApproval` is required for high, production, financial, credential and destructive risk. */
    OperatorAgentDelegationHandoffRequest: {
      envelope: {
        /** Defaults to `dlg-<uuid>`. */
        id?: string;
        sender: string;
        recipient: string;
        principal: string;
        purpose: string;
        capabilities: (string)[];
        scope?: {
          repo?: string;
          instance?: string;
        };
        audience: string;
        expiresAt: string;
        /** Defaults to `n-<uuid>`. */
        nonce?: string;
      };
      acceptedCapabilities: (string)[];
      action: {
        capability: string;
        nonce: string;
        risk: "low" | "medium" | "high" | "production" | "financial" | "credential" | "destructive";
        humanApproval?: {
          approvedBy: string;
          approvedAt: string;
        };
      };
    };
    /** One bounded, attributable receipt for an executed or refused delegated use (src/lib/automation-action.ts's `DelegationReceipt`). Identity fields are capped at 200 characters and `reason` at 240, each plus a trailing ellipsis when cut. */
    DelegationReceipt: {
      receiptId: string;
      envelopeId: string;
      parentReceiptId?: string;
      capability: string;
      audience: string;
      actorIdentity: string;
      decidedAt: string;
      outcome: "executed" | "refused";
      code?: DelegationRefusalCode;
      reason: string;
    };
    /** Every reason a delegation step can be refused for (src/lib/automation-action.ts's `DelegationRefusalCode`). */
    DelegationRefusalCode: "unknown-envelope" | "expired" | "revoked" | "parent-revoked" | "identity-mismatch" | "already-accepted" | "empty-acceptance" | "capability-widened" | "expiry-widened" | "not-accepted" | "wrong-audience" | "capability-not-accepted" | "replayed-nonce" | "human-gate-required" | "audit-unavailable";
    OperatorAgentDelegationHandoffResult: {
      ok: true;
      receipt: DelegationReceipt;
    };
    /** A refused handoff, in one of two shapes: refused at the recipient's acceptance step (`stage: accept`, `code`, `detail`; no receipt), or refused at execution (`receipt`, whose `outcome` is `refused` and whose `code` names why). */
    OperatorAgentDelegationHandoffRefusal: {
      ok: false;
      stage?: "accept";
      code?: DelegationRefusalCode;
      detail?: string;
      receipt?: DelegationReceipt;
    };
    FollowUpQuietHours: {
      timezone: string;
      start: string;
      end: string;
    };
    FollowUpNotificationPolicy: {
      enabled: boolean;
      quietHours?: FollowUpQuietHours;
    };
    /** A bounded follow-up candidate. It must carry a deadline or dependency and exactly one next action or question. */
    FollowUpCandidate: {
      version: "follow-up-policy-v1";
      candidateId: string;
      sourceEvent: string;
      workstream: string;
      reason: string;
      freshness: "verified" | "stale" | "unavailable";
      deadline?: string;
      dependency?: string;
      quietHours?: FollowUpQuietHours;
      deduplicationKey: string;
      maxAttempts: number;
      owner: string;
      nextAction?: string;
      nextQuestion?: string;
      createdAt: string;
    };
    FollowUpReceipt: {
      delivered: boolean;
      answered?: boolean;
      systemActed: boolean;
      authority?: string;
      completed: false;
      permissionToAct: boolean;
      at: string;
    };
    FollowUpHistory: {
      version: "follow-up-policy-v1";
      candidateId: string;
      sourceEvent: string;
      workstream: string;
      reason: string;
      freshness: "verified" | "stale" | "unavailable";
      deadline?: string;
      dependency?: string;
      quietHours?: FollowUpQuietHours;
      deduplicationKey: string;
      maxAttempts: number;
      owner: string;
      nextAction?: string;
      nextQuestion?: string;
      createdAt: string;
      state: "scheduled" | "eligible" | "snoozed" | "suppressed" | "asked" | "accepted" | "rejected" | "expired" | "blocked";
      attempts: number;
      events: (Record<string, never>)[];
      receipt?: FollowUpReceipt;
      notificationPolicy?: FollowUpNotificationPolicy;
      snoozedUntil?: string;
    };
    FollowUpDecisionRequest: {
      followUpId: string;
      action: "snooze" | "reject" | "revoke" | "answer";
      until?: string;
      answer?: string;
      note?: string;
    };
    FollowUpDecisionResult: {
      ok: boolean;
      followUpId: string;
      action: "snooze" | "reject" | "revoke" | "answer";
      at: string;
      receipt: {
        contactState: string;
        deliveryState?: string;
      };
    };
    FollowUpList: {
      followUps: (FollowUpHistory)[];
      source: "ledger";
    };
    /** One `.remudero/skills/<name>.yaml` entry (lib/skill.ts's `Skill`) -- the panel button IS this registry entry (MASTER-PLAN §5B). `name` is the file's basename, never a `name:` field inside the body, so it can never drift from what `rmd skill list` reports it under. */
    SkillEntry: {
      /** The skill's identity -- its filename minus `.yaml`. */
      name: string;
      tools: (string)[];
      permission_profile: string;
      output_contract: string;
      grounding_sources: (string)[];
      gate: string;
      tier: string;
    };
    /** GET /v1/skills's body -- one SkillEntry per `.remudero/skills/<name>.yaml`, resolved fresh on every request (src/lib/panel-skills.ts). */
    SkillsListResult: {
      skills: (SkillEntry)[];
    };
    /** POST /v1/skills/run's body -- which registry skill to invoke, an optional mode, and (for `plan`/`clarify`, i.e. Refine) the plan task id it targets. */
    RunSkillRequest: {
      /** A name present in the `.remudero/skills/<name>.yaml` registry (validated against GET /v1/skills's own source). */
      skill: string;
      /** The skill mode, e.g. "clarify" for Refine (§5B: plan is ONE skill, THREE MODES). */
      mode?: string;
      /** The plan/tasks.yaml task id this invocation targets. Required for `plan`/`clarify` (Refine). */
      taskId?: string;
    };
    /** POST /v1/skills/run's body -- the invoked skill echoed back plus the grill it parked. Today always carries a `grilling` `feedback` entry: Refine is the only wired skill/mode, and Refine always grills (grounds via the real §5C linter, never proposes outright). */
    RunSkillResult: {
      ok: boolean;
      skill: string;
      mode?: string;
      taskId: string;
      feedback: FeedbackEntry;
      /** W1-T5626: `queued` when this write's feedback record was staged under the state root for the daemon's landing sweep (W1-T5460) and is not yet on origin/main; absent when the record was not staged. */
      landing?: "queued";
    };
    ExternalEffectPostcondition: {
      path: string;
      /** JSON value expected at the connector path. */
      equals: Record<string, never>;
      description?: string;
    };
    ExternalEffect: {
      version: "external-effect-v1";
      originatingActionId: string;
      originatingReceiptId: string;
      capabilityGrantId: string;
      connector: string;
      targetIdentity: string;
      requestedOperation: string;
      preconditionSnapshot: Record<string, never>;
      expectedPostconditions: (ExternalEffectPostcondition)[];
      observedState?: Record<string, never>;
      observation: {
        status: "fresh" | "stale" | "unavailable";
        observedAt?: string;
        ageMs?: number;
        maxAgeMs: number;
      };
      idempotencyKey: string;
      reconciliationState: "applied" | "refused" | "pending" | "partially-applied" | "drifted" | "stale" | "unobservable";
      partialSuccess?: {
        satisfied: (string)[];
        unsatisfied: (string)[];
      };
      retryPath: {
        kind: "none" | "retry" | "compensation";
        allowed: boolean;
        reason: string;
        attemptNumber?: number;
      };
      /** Opaque digest of redacted connector evidence; raw provider output is never stored. */
      evidenceReference: string;
      safeToComplete: boolean;
      reason?: string;
    };
    /** The bounded provider-auth-v1 browser projection. Provider credentials, credential homes, raw app-server payloads, and transcripts never cross this boundary. */
    ProviderAuthProjection: {
      version: "provider-auth-v1";
      sessionId: string;
      provider: "claude" | "codex";
      profileId: string | null;
      label: string | null;
      state: "unavailable" | "unsupported" | "awaiting_browser" | "complete" | "failed" | "expired" | "cancelled";
      /** The provider's login page, on an allowlisted host only. */
      authUrl: string | null;
      /** W1-T19904: the one-time code to enter on the page at `authUrl`. Present only while a Codex login waits for it. */
      userCode?: string;
      expiresAt: string;
      reason?: string;
      /** W1-T10380: a redacted label for the account a completed login now runs the fleet on. Never a token, an email in full, or a credential path. */
      accountLabel?: string;
    };
    ProviderAuthCodeRequest: {
      sessionId: string;
      /** The authorization code the provider's page showed, pasted once. Never logged and never echoed in a projection. */
      code: string;
    };
    ProviderAuthStartRequest: {
      provider: "claude" | "codex";
      /** Opaque server-configured provider profile id; never a credential or path. */
      profileId: string;
    };
    BenchmarkQualityCoverage: {
      denominator: number;
      observed: number;
      noTerminal: number;
      notRecorded: number;
    };
    RoutingPoolCorpus: {
      id: string;
      version: string;
    };
    /** The fixed reviewed route a task class falls back to. It is always named, never hidden. */
    RoutingPoolBaseline: {
      provider: string;
      model: string;
      effort: string;
      reviewedBy: string;
    };
    /** One provider/model/effort candidate. Only a ready, promoted candidate with comparable, fresh, joined and complete evidence is admissible. An unmeasured aggregate is null and is never read as zero. */
    RoutingPoolCandidate: {
      id: string;
      provider: string;
      model: string;
      effort: string;
      adapter: string;
      toolProfile: string;
      corpus: (RoutingPoolCorpus) | (null);
      lastProbeAt: string | null;
      promotedBy: string | null;
      capabilities: (string)[];
      aggregates: {
        samples: number;
        joinedSamples: number;
        successRate: number | null;
        quality: number | null;
        costUsdPerTask: number | null;
        latencyMsP50: number | null;
      };
      readiness: "benchmarking" | "ready" | "failed" | "unavailable";
      admissible: boolean;
      reason?: "not-ready:benchmarking" | "not-ready:failed" | "not-ready:unavailable" | "not-promoted" | "corpus-incomparable" | "stale-evidence" | "unjoined-evidence" | "evidence-missing" | "over-budget" | "capability-missing";
    };
    /** routing-pool-v1 (W1-T3958). The reviewed pool per task class and capability tier. When no pool is configured or the file is invalid, state is unavailable, a reason is given, and pools is empty. A selection made from this pool picks a ready candidate, keeps a session's pinned route, falls back to the baseline, or refuses by name; its receipt (pool revision, candidate set, chosen model and effort, reason, fallback, terminal join key) rides on the Codex model decision. */
    RoutingPoolProjection: {
      version: "routing-pool-v1";
      state: "observed" | "unavailable";
      reason?: string;
      revision: string | null;
      generatedAt: string | null;
      asOf: string;
      stale: boolean;
      pools: ({
        taskClass: string;
        capabilityTier: string;
        corpus: RoutingPoolCorpus;
        baseline: RoutingPoolBaseline;
        readyCandidates: number;
        candidates: (RoutingPoolCandidate)[];
      })[];
    };
    /** Internal evidence coverage, not a causal model score or public release. Local assignment and run identifiers are join keys only and never appear in this response. API request estimates and subscription notional amounts are separate; neither is an invoice. */
    BenchmarkQualityProjection: {
      version: "benchmark-quality-v1";
      state: "observed" | "unavailable";
      reason?: string;
      asOf: string | null;
      latestSourceAt: string | null;
      sourceRows: {
        assignments: number;
        terminals: number;
        invalidAssignments: number;
        terminalsWithoutAssignmentId: number;
      };
      assignments: number;
      joinedTerminalOutcomes: number;
      assignmentsWithoutTerminal: number;
      terminalsWithoutAssignment: number;
      duplicates: {
        assignmentRows: number;
        terminalRows: number;
      };
      outcomes: {
        success: number;
        failure: number;
        unavailable: number;
      };
      modelEvidence: {
        requestedDifferentFromSelected: number;
        servedDifferentFromSelected: number;
      };
      experimentalCrossover: "unavailable-no-random-allocation-receipt";
      coverage: {
        taskClass: BenchmarkQualityCoverage;
        risk: BenchmarkQualityCoverage;
        requestedModel: BenchmarkQualityCoverage;
        selectedModel: BenchmarkQualityCoverage;
        provider: BenchmarkQualityCoverage;
        effort: BenchmarkQualityCoverage;
        outcome: BenchmarkQualityCoverage;
        servedModel: BenchmarkQualityCoverage;
        tokens: BenchmarkQualityCoverage;
        duration: BenchmarkQualityCoverage;
        billingMode: BenchmarkQualityCoverage;
        cost: BenchmarkQualityCoverage;
      };
      accounting: {
        source: "worker-result-estimate-not-invoice";
        apiRequestsWithCost: number;
        apiRequestCostUsd: number;
        subscriptionCallsWithNotionalCost: number;
        subscriptionNotionalCostUsd: number;
        unclassifiedCostRows: number;
      };
    };
    /** The data-status envelope the console read cache splices into every JSON object body a CACHED read route serves (src/lib/console-snapshot-cache.ts's `ConsoleResponseStaleness`, applied by src/lib/serve.ts's `boundConsoleReadRoute` to GET /v1/recent and GET /v1/daemon-health among others). The same facts ride the `x-rmd-cache-state`, `x-rmd-cache-age-ms` and `x-rmd-generated-at` response headers. */
    ConsoleResponseStaleness: {
      /** The body's own data-status. `unavailable` means no live computation has produced a snapshot yet and the body is the route's documented fallback. */
      status: "fresh" | "stale" | "unavailable";
      stale: boolean;
      /** Milliseconds since the served snapshot was computed; null when none exists. */
      ageMs: number | null;
      /** When the served snapshot was computed; null when none exists. */
      generatedAt: string | null;
      /** A background recomputation is in flight. */
      refreshing: boolean;
      /** The request-path budget the cache waited before answering from a fallback. */
      budgetMs: number;
      /** Why the snapshot is stale or unavailable, when a cause was observed. */
      reason?: string;
    };
    /** One Claude usage window (src/lib/account-usage.ts's `UsageWindowReading`). An absent `percentUsed` means UNKNOWN, never 0. */
    UsageWindowReading: {
      percentUsed?: number;
      resetsAt?: string;
    };
    /** GET /v1/account-usage's body (src/lib/account-usage.ts's `AccountUsageSnapshot`, built by `deriveAccountUsage`). Every value field is ABSENT, never zero, when its source could not be read. Identity fields come from `~/.claude.json`'s `oauthAccount` and never carry a credential. */
    AccountUsageSnapshot: {
      accountEmail?: string;
      accountUuid?: string;
      accountOrg?: string;
      fiveHour?: UsageWindowReading;
      sevenDay?: UsageWindowReading;
      /** The usage reading's own as-of. Absent iff `usageUnknownReason` is present. */
      usageAsOf?: string;
      usageAgeMs?: number;
      /** Why the usage windows are UNKNOWN; absent when the reading is good. */
      usageUnknownReason?: "unreadable" | "no-cache" | "account-mismatch" | "too-old";
      /** Exactly one of `creditState` / `creditUnknownReason` is present. */
      creditState?: "subscription" | "credits";
      creditUnknownReason?: "not-exposed" | "unrecognised-value";
      /** Which `~/.claude.json` field the credit state was read from, when one was found. */
      creditStateField?: string;
      /** The headroom governor's posture per the newest `daemon.headroom` ledger line. */
      governor: "armed" | "telemetry-only" | "unknown";
      governorAsOf?: string;
      governorAgeMs?: number;
      /** `deferred` only while a `daemon.cost_governor` line says dispatch is being held; absent evidence reads `unknown`, never healthy. */
      costGovernor: "deferred" | "unknown";
      costGovernorAsOf?: string;
      costGovernorAgeMs?: number;
      costGovernorObservedUsd?: number;
      costGovernorCeilingUsd?: number;
      queueGovernor: "deferred" | "unknown";
      queueGovernorAsOf?: string;
      queueGovernorAgeMs?: number;
      queueGovernorObservedOpenCount?: number;
      queueGovernorWipLimit?: number;
      dailyCostCeilingUsd?: number;
      dailyCostCeilingProvenance?: "overridden" | "default" | "instance-share";
      dailyCostCeilingDefaultUsd?: number;
      dailyCostCeilingFallbackReason?: string;
      dailyCostCeilingAuditAsOf?: string;
      dailyCostCeilingAuditWho?: string;
      dailyCostCeilingAuditFromUsd?: number;
      dailyCostCeilingAuditToUsd?: number;
      dailyCostCeilingAuditEffectiveUsd?: number;
      /** The scope note carried in the payload so a render can never drop it. */
      measures: string;
    };
    /** GET /v1/control/status's body (src/lib/panel-actions.ts's `FleetControlStatus`): the Pause/Resume/STOP/quiet-hours button states derived from the fleet-control flag files, plus heartbeat evidence of whether the daemon is actually running. */
    FleetControlStatus: {
      paused: boolean;
      /** Human-readable detail, present only while paused. */
      pauseDetail?: string;
      stopped: boolean;
      /** Human-readable detail, present only while stopped. */
      stopDetail?: string;
      quietHours: boolean;
      /** Whether a `daemon.*` heartbeat falls inside the liveness bound. OMITTED, never a fabricated false, when the ledger gives no evidence either way. */
      daemonLive?: boolean;
      /** The evidence behind `daemonLive`, always present. `fresh-poll` -> live; `last-poll-stale` and `no-daemon-activity` -> not live; `ledger-empty`, `ledger-absent` and `ledger-unreadable` -> `daemonLive` omitted. */
      daemonLiveReason: "fresh-poll" | "last-poll-stale" | "no-daemon-activity" | "ledger-empty" | "ledger-absent" | "ledger-unreadable";
    };
    /** The serve process's own event-loop delay over a rolling one-minute window (src/lib/daemon-health.ts's `EventLoopLag`). */
    EventLoopLag: {
      p50Ms: number;
      p99Ms: number;
      maxMs: number;
      windowMs: number;
    };
    /** One `/proc/pressure/<resource>` reading, percent of wall time (src/lib/daemon-health.ts's `PressureReading`). */
    PressureReading: {
      someAvg10: number;
      someAvg60: number;
      fullAvg10?: number;
    };
    /** The host's PSI pressure per resource (src/lib/daemon-health.ts's `HostPressure`). A resource whose pressure file is absent or unparsable reads the literal `"unknown"`, never 0. */
    HostPressure: {
      cpu: (PressureReading) | ("unknown");
      io: (PressureReading) | ("unknown");
      memory: (PressureReading) | ("unknown");
    };
    /** The serve checkout's own freshness, the SAME reading the stale-code restart decision acts on (src/lib/daemon-health.ts's `GatewayCheckoutState`). Each field reads the literal `"unknown"` until it has been checked. */
    GatewayCheckoutState: {
      /** The checkout's HEAD sha, or `unknown`. */
      head: string;
      behindBy: (number) | ("unknown");
      dirty: (boolean) | ("unknown");
      dirtyPaths?: (string)[];
      /** ISO-8601 time of the check, or `unknown`. */
      checkedAt: string;
      detail?: string;
    };
    /** GET /v1/daemon-health's body (src/lib/daemon-health.ts's `DaemonHealthSnapshot`). Every field whose own source could not be read is ABSENT, never a placeholder. `hostPressure` and `gatewayCheckout` are always sent by the live handler; they are optional here because the console read cache's fallback body (src/lib/serve.ts's `fallbackBodyForCachedRead`, served before any live snapshot exists) carries only `pollIntervalMs` and `staleness`. */
    DaemonHealthSnapshot: {
      lastPollTs?: string;
      lastPollAgeMs?: number;
      pollIntervalMs: number;
      /** `lastPollTs + pollIntervalMs`; absent with no `lastPollTs`. */
      nextPollAt?: string;
      diskFreeBytes?: number;
      rateLimitRemaining?: number;
      eventLoopLag?: EventLoopLag;
      hostPressure?: HostPressure;
      gatewayCheckout?: GatewayCheckoutState;
      staleness?: ConsoleResponseStaleness;
    };
    /** One fix-verification lifecycle record as GET /v1/incidents projects it (src/lib/incident-lifecycle.ts's `IncidentWire`). */
    IncidentRecord: {
      fingerprint: string;
      title: string;
      source: "console" | "gateway" | "daemon";
      kind: "exception" | "http_5xx" | "latency" | "invariant";
      status: "new" | "filed" | "building" | "deployed" | "verified" | "regressed";
      firstSeen: string;
      lastSeen: string;
      count24h: number;
      feedbackId: string | null;
      pr: number | null;
    };
    GardenerRuntimeEntry: {
      name: string;
      enabled: boolean;
      scope: "repository" | "host" | "fleet";
      cadenceMs: number;
      phase: "scheduled" | "queued" | "running" | "completed" | "failed" | "cancelled" | "idle";
      observedAt: string;
      passId: string | null;
      nextDueAt: string | null;
      queueMs: number | null;
      executionMs: number | null;
      exit: number | null;
      reason: "inputs-unchanged" | "process-completed" | "process-failed" | "signal-or-cancelled" | "spawn-failed" | "memory-budget-shortfall" | "admission-rank" | null | null;
      attempts: number;
      completions: number;
      failures: number;
      lastCompletedAt: string | null;
      lastSuccessAt: string | null;
      lastFailureAt: string | null;
      /** The median time from a completed pass to the first ask of the next one, carried across restarts. */
      dueIntervalMedianMs: number | null;
      dueIntervalSamples: number;
    };
    /** Bounded registered off-loop gardener receipts. Counters cover this daemon run only. Completed means process exit zero, not a measured improvement. Host/fleet scope is not attributed to a repository. Missing cost or outcome attribution is never zero. */
    GardenersResult: {
      version: 1;
      repository: string;
      daemonRunId: string;
      codeSha: string | null;
      configuredAt: string;
      observedAt: string;
      generatedAt: string;
      gardens: (GardenerRuntimeEntry)[];
      coverage: "registered-off-loop";
      counterWindow: "daemon-run";
      outcomeAssessment: "not_collected";
      spend: null;
      opportunityEvidence?: GardenerOpportunityEvidence;
    };
    /** Independent saved opportunity registry, not the registered off-loop gardener inventory. All counts are stored classifications, not newly verified PR/deployment/benefit evidence. No cost or causal improvement claim is made. Missing, mixed, invalid or oversized registries are unavailable, not zero. Empty arrays have no reconciliation timestamp. */
    GardenerOpportunityEvidence: (GardenerOpportunityReport) | (GardenerOpportunityUnavailable);
    GardenerOpportunityReport: {
      version: 1;
      repository: string;
      readAt: string;
      coverage: "saved-opportunity-registry";
      countSemantics: "reported_states_not_verified_outcomes";
      state: "reported";
      total: number;
      counts: Record<string, number>;
      oldestReconciledAt: string | null;
      latestReconciledAt: string | null;
      improvementEffects: (SavedImprovementEffect)[];
    };
    GardenerOpportunityUnavailable: {
      version: 1;
      repository: string | null;
      readAt: string;
      coverage: "saved-opportunity-registry";
      countSemantics: "reported_states_not_verified_outcomes";
      state: "unavailable";
      reason: "scope_unavailable" | "not_collected" | "unreadable" | "malformed" | "oversized" | "repository_mismatch" | "clock_skew" | "corpus_changed";
    };
    GardenersUnavailable: {
      error: "gardeners_unavailable";
      reason: "not_collected" | "unreadable" | "repository_mismatch" | "clock_skew";
    };
    /** GET /v1/incidents's body -- the lifecycle store, newest `lastSeen` first. */
    IncidentsResult: {
      incidents: (IncidentRecord)[];
      generatedAt: string;
    };
    /** GET /v1/incidents's 503 -- the lifecycle store exists but could not be read, reported as an error rather than the `200 {incidents: []}` a quiet fleet returns. */
    IncidentsUnavailable: {
      error: "incidents_unavailable";
      /** `malformed` or `unreadable` from the production store reader. */
      reason: string;
    };
    /** One reported stack frame -- file and function only; a line number is never part of the wire shape. */
    IncidentEventFrame: {
      file: string;
      fn: string;
    };
    /** POST /v1/console/telemetry (src/lib/console-telemetry.ts): one batch of the console's latency beacon, at most 50 records. Fields a record carries that are not declared here are dropped. */
    ConsoleTelemetryRequest: {
      records: (ConsoleLatencyRecord)[];
    };
    /** One applied view update as the console measured it; each becomes one `console.latency` ledger row. Durations are milliseconds, 0 to 3600000, rounded. Browser-side hops are measured on the browser clock; `transportMs` alone uses `clockOffsetMs`, the offset estimated from the events stream's `hello.serverNow`. */
    ConsoleLatencyRecord: {
      view: string;
      /** The view key; empty for an unkeyed view. */
      key: string;
      cause: "body" | "judge" | "hello" | "poll";
      /** The serve-clock time of the view event */
      emittedAt?: string;
      /** View event emitted by serve to received by the browser. */
      transportMs?: number;
      /** The refetch */
      fetchMs?: number;
      /** The core read inside the refetch */
      coreMs?: number;
      /** Response to the view store applying it. */
      applyMs?: number;
      /** Store update to the next painted frame. */
      paintMs?: number;
      /** View event emitted to painted. */
      totalMs?: number;
      /** The browser clock minus serve's. */
      clockOffsetMs?: number;
    };
    ConsoleTelemetryResult: {
      /** Records ledgered as console.latency rows. */
      accepted: number;
      /** Records past the pace of about one row a second */
      dropped: number;
    };
    /** POST /v1/incidents/events's body (src/lib/incident-events.ts's `IncidentEventInput`, validated by `validateIncidentEventBody`). At most 16 KiB. The daemon scrubs `message` and `route` (query/fragment stripped; token, email and uuid shapes redacted) and caps `message` at 500 characters and `frames` at 20 before anything is stored. W1-T13131: `template_id` must name a source-owned catalog template (src/lib/incident-templates.ts) declared for this `kind` and `source`; the fingerprint is that template's, never the message, name, route or frames. An event without one is refused with 422. */
    IncidentEventRequest: {
      /** A catalog template id. A missing, malformed, unknown or mismatched id is refused (422). */
      template_id: string;
      source: "console" | "gateway" | "daemon";
      kind: "exception" | "http_5xx" | "latency" | "invariant";
      name: string;
      message: string;
      frames?: (IncidentEventFrame)[];
      route?: string;
      sha?: string;
      /** An ISO date string (any value `Date.parse` accepts). */
      at: string;
    };
    /** POST /v1/incidents/events's answer. `sampled` is true once the fingerprint has passed the per-minute cap; a sampled event writes at most one `incident.sampled` row per window. */
    IncidentEventResult: {
      fingerprint: string;
      accepted: true;
      sampled: boolean;
    };
    /** POST /v1/incidents/events's 422 (W1-T13131) -- the event's template did not resolve, so it was never fingerprinted. One payload-free `incident.refused` row (reason, source, kind) is ledgered per refused input; past 20 per reason/source/kind per minute ONE `incident.refused_sampled` row is written and later refusals in that window answer `sampled: true` and write nothing. */
    IncidentEventRefused: {
      error: "template_refused";
      reason: "missing" | "malformed" | "unknown" | "mismatched";
      accepted: false;
      sampled: boolean;
    };
    /** POST /v1/incidents/events's 413 -- the raw body exceeded 16 KiB and was not read further. */
    IncidentIngestBodyTooLarge: {
      error: "body_too_large";
    };
    /** One of the eight onboarding checks (src/lib/onboarding-readiness.ts's `OnboardingReadinessCheck`). */
    OnboardingReadinessCheck: {
      id: "app-access" | "default-branch" | "branch-protection" | "ci-workflows" | "agent-instructions" | "test-command" | "plan-layout" | "already-onboarded";
      /** `unknown` only when the read could not be completed, never for a definitive GitHub answer. */
      status: "pass" | "warn" | "fail" | "unknown";
      reason: string;
      evidence?: string;
    };
    /** GET /v1/onboarding/readiness's body (src/lib/onboarding-readiness.ts's `OnboardingReadinessReport`): each check independently pass/warn/fail/unknown, never one verdict hiding which check said what. */
    OnboardingReadinessReport: {
      /** `owner/name`. */
      repo: string;
      checks: (OnboardingReadinessCheck)[];
    };
    /** GET /v1/peek's body (src/lib/serve.ts's `buildPeekRoute`): the tail of one run's `state/runs/<runId>.tail`, at most 500 lines and 64 KiB. A missing or unreadable tail is `found: false` with a named `reason`, never a silent empty body. */
    PeekResult: {
      runId: string;
      /** Whether the run is in flight, per the daemon's own live-run reader. */
      live: boolean;
      found: boolean;
      lines: (string)[];
      /** Present only when `found` is false. */
      reason?: string;
    };
    /** Whole-plan task counts derived from GitHub, never the plan's decorative `status:` field (src/lib/panel-graph.ts's `PlanProgress`). Under `unknown` the last observed reading is carried forward with its `asOf`; the counts are absent only on a first reading taken during an outage. */
    PlanProgress: {
      done?: number;
      inFlight?: number;
      queued?: number;
      total?: number;
      unknown: boolean;
      asOf?: string;
      unavailableReason?: string;
    };
    /** One MASTER-PLAN section's filed/merged pair (src/lib/panel-graph.ts's `PlanSectionCount`). */
    PlanSectionCount: {
      heading: string;
      filed: number;
      merged: number;
    };
    /** One frontier row in the dispatcher's own order (src/lib/panel-graph.ts's `FrontierRow`). */
    FrontierRow: {
      id: string;
      title: string;
      runnable: boolean;
      /** The TypeScript union also names `verify-human`, but `buildPlanFrontier` excludes those tasks from the frontier, so no served row carries it. */
      reasonKind: "file-order" | "unmet-dependency" | "circuit-breaker" | "blocked";
      reason: string;
    };
    /** W1-T5639 (src/lib/serve-plan-reload.ts's `PlanSourceOutcome`): where the plan behind a response came from. `loaded` is a successful read, an intentionally empty plan included. `unavailable` is a plan serve has not yet read: nothing derived from it is evidence, so a count, classification or decision is never served from it. `stale` is a dated last-known-good plan whose latest refresh failed (`failure`); it is never a current generation. `generation` moves only on a successful read. Never inferred from a task count. */
    PlanSource: {
      state: "loaded" | "unavailable" | "stale";
      /** Plans adopted so far; 0 while the first read has not succeeded. */
      generation: number;
      /** What was read -- a commit (`ref:<repo>@<sha>`) or the plan files' identity. Absent while unavailable. */
      identity?: string;
      /** When the plan this response carries was read. Absent while unavailable. */
      observedAt?: string;
      /** The latest failed read, present on `unavailable` and `stale`. The reason is bounded text. */
      failure?: {
        reason: string;
        failedAt: string;
      };
    };
    /** GET /v1/plan/view's body -- progress, per-section counts and the frontier off one plan projection. Under an `unavailable` `planSource` it carries `progress.unknown` with no counts, and empty `sections` and `frontier` that are NOT evidence of an empty plan. */
    PlanViewResult: {
      planSource?: PlanSource;
      progress: PlanProgress;
      sections: (PlanSectionCount)[];
      frontier: (FrontierRow)[];
    };
    ProviderRoutingWindowStatus: {
      name: string;
      usedPercent: number;
      resetsAt?: string;
    };
    /** Manual reset readiness -- a count and the earliest expiry only, never a credit id. `earliestExpiresAt` is the provider's own numeric timestamp, passed through unconverted. */
    ProviderRoutingResetCreditsStatus: {
      availableCount: number;
      earliestExpiresAt?: number;
    };
    CodexModelDecisionOptionStatus: {
      id: string;
      displayName?: string;
      supportedEfforts: (string)[];
      accountDefault: boolean;
      mapped: boolean;
      eligible: boolean;
      selected: boolean;
      windows: (ProviderRoutingWindowStatus)[];
      reason?: "unmapped" | "unsupported-effort" | "quota-unreadable" | "below-reserve" | "divergence-incident";
    };
    CodexModelDecisionStatus: {
      requestedCapability: "economy" | "balanced" | "frontier";
      requestedEffort: string;
      mappedCandidates: (string)[];
      options: (CodexModelDecisionOptionStatus)[];
      selectedModel?: string;
      selectedEffort?: string;
      preferredModel?: string;
      preferenceBypass?: "unmapped" | "unsupported-effort" | "quota-unreadable" | "below-reserve" | "not-visible" | "divergence-incident";
    };
    ProviderRoutingProviderStatus: {
      provider: "claude" | "codex" | "cash" | "openweight";
      readable: boolean;
      windows: (ProviderRoutingWindowStatus)[];
      allocationWindows?: (ProviderRoutingWindowStatus)[];
      reason?: "capacity-unreadable" | "authentication-unavailable" | "capacity-unavailable";
      accountLabel?: string;
      model?: string;
      effort?: string;
      modelDecision?: CodexModelDecisionStatus;
      resetCredits?: ProviderRoutingResetCreditsStatus;
    };
    ProviderRoutingSelectedStatus: {
      provider: "claude" | "codex" | "cash" | "openweight";
      tightestRemainingPercent: number;
      allocationWeight?: number;
      allocationSharePercent?: number;
      accountLabel?: string;
      model?: string;
      effort?: string;
    };
    ProviderRoutingModelHealthStatus: {
      requestedModel?: string;
      routedModel?: string;
      state: "healthy" | "degraded" | "unknown";
      source: "fresh" | "stale" | "unknown";
      eligible: boolean;
    };
    ProviderPark: {
      provider: "claude" | "codex" | "cash" | "openweight";
      until: string;
    };
    CodexModelPreference: {
      capability: "economy" | "balanced" | "frontier";
      effort: string;
      model: string;
    };
    /** The committed host policy an override is measured against (src/lib/provider-routing-policy.ts's `CommittedProviderRoutingPolicy`). */
    ProviderRoutingCommittedPolicy: {
      enabledProviders: ("claude" | "codex" | "cash" | "openweight")[];
      preference: "automatic";
      reservePercent: number;
      /** Always empty -- the committed policy parks nothing. */
      parks: (ProviderPark)[];
      /** Always null -- the committed policy states no model preference. */
      codexModelPreference: null;
    };
    /** The effective provider-routing policy (src/lib/provider-routing-policy.ts's `EffectiveProviderRoutingPolicy`). GET /v1/provider-routing re-resolves it live on every request, so a console write, expiry or clear is visible before the next dispatch. */
    ProviderRoutingPolicyStatus: {
      provenance: "default" | "overridden";
      committed: ProviderRoutingCommittedPolicy;
      enabledProviders: ("claude" | "codex" | "cash" | "openweight")[];
      /** Enabled providers after active parks are applied. */
      routableProviders: ("claude" | "codex" | "cash" | "openweight")[];
      preference: "automatic" | "claude" | "codex" | "cash" | "openweight";
      reservePercent: number;
      parks: (ProviderPark)[];
      codexModelPreference?: CodexModelPreference;
      overrideExpiresAt?: string;
      writtenAt?: string;
      writerFingerprint?: string;
      /** Present only when a stored override was refused and the committed policy was used instead. */
      fallback?: {
        reason: "unreadable" | "malformed" | "unsupported-version" | "expired" | "incompatible-with-config";
      };
    };
    ProviderRoutingPreferenceBypass: {
      provider: "claude" | "codex" | "cash" | "openweight";
      reason: "unreadable" | "below-reserve" | "excluded";
    };
    /** GET /v1/provider-routing's body: the daemon's last provider-routing decision as the daemon wrote it to `state/provider-routing-status.json` (src/lib/provider-routing-status.ts's `ProviderRoutingStatus`, projected field by field by `readProviderRoutingStatus`), with `policy` overlaid by a live resolution. The console process never probes a provider. */
    ProviderRoutingStatus: {
      version: number;
      state: "unknown" | "not-probed" | "selected" | "blocked";
      freshness: "fresh" | "stale" | "not-probed" | "unknown";
      /** Why the status is `unknown`. */
      reason?: "absent" | "unreadable" | "malformed" | "unsupported-version";
      enabledProviders?: ("claude" | "codex" | "cash" | "openweight")[];
      reservePercent?: number;
      observedAt?: string;
      freshUntil?: string;
      providers?: (ProviderRoutingProviderStatus)[];
      selected?: ProviderRoutingSelectedStatus;
      blockedReason?: "no-provider-headroom";
      /** When `modelHealth` and the stored `policy` were observed. A newer policy refresh file replaces both and leaves `observedAt` as it is. */
      policyObservedAt?: string;
      modelHealth?: ProviderRoutingModelHealthStatus;
      policy?: ProviderRoutingPolicyStatus;
      preferenceBypass?: ProviderRoutingPreferenceBypass;
    };
    /** One input a view was computed from (src/lib/views.ts's `ViewSource`). */
    ViewSource: {
      name: string;
      /** The input's own as-of time; null when it has none yet. */
      asOf: string | null;
      state: "fresh" | "stale" | "unavailable";
      /** Display prose only; never parse it. The structured fields below say why (src/lib/view-freshness.ts). */
      reason?: string;
      kind?: "ledger" | "read-model" | "github" | "plan" | "host-probe" | "analytics" | "inbox-store" | "feedback-store" | "question-store" | "incidents-store" | "git" | "account" | "registry" | "repositories";
      instance?: string;
      /** Why the source is not fresh. */
      phase?: "warming" | "catching_up" | "refreshing" | "behind" | "failed" | "elsewhere";
      /** How far behind the source is, measured when serve judged it for this response. */
      lagMs?: number;
      /** How long until the source is caught up, when that is known (a catching-up projector). */
      etaMs?: number;
      /** The bound the source is judged against, so a client can age it between events. */
      budgetMs?: number;
    };
    /** GET /v1/views/versions and the `hello` event on GET /v1/views/events (docs/views.md): the version of every served view body, which is its ETag, by view name and key. A view whose switch is not `serve` has no versions and is listed in `disabled`. */
    ViewVersions: {
      /** View name to (key to ETag). An unkeyed view has the empty key. */
      views: Record<string, Record<string, string>>;
      disabled: (string)[];
    };
    /** The first event on every GET /v1/views/events connection (`event: hello`): ViewVersions flattened (this generator's subset has no allOf) plus the process's `bootId` (each event id is `<bootId>:<seq>`) and `serverNow`. */
    ViewHello: {
      bootId: string;
      serverNow: string;
      views: Record<string, Record<string, string>>;
      disabled: (string)[];
    };
    /** A `view` event on GET /v1/views/events. The served body of (view, key) now has this ETag. */
    ViewEvent: {
      view: string;
      key: string;
      etag: string;
      stale: boolean;
      emittedAt: string;
      asOf: string | null;
      /** `body`: the read-model worker posted a new body. `judge`: re-judging the sources flipped `stale`. */
      cause: "body" | "judge";
      /** Present when the judged body is at most 4 KiB: the whole view body a GET of (view, key) answers with this `etag`, so the client applies it without a refetch. A larger body is refetched with If-None-Match. */
      body?: Record<string, never>;
    };
    /** The last event on a GET /v1/views/events stream that serve ends (a drain, or a subscriber stalled too long). */
    ViewHandover: {
      /** `recycle` on a drain, `slow_consumer` for a stalled subscriber. */
      reason: string;
      retryMs: number;
    };
    /** GET /v1/views/nav-badge (docs/views.md). The view envelope every /v1/views/<name> route answers: `version` is `data`'s schema version, `asOf` the oldest source's as-of, `stale` true when any source is stale or unavailable. A cold input makes its count absent with a `reason`, never a zero. */
    NavBadgeView: {
      view: "nav-badge";
      version: 1;
      generatedAt: string;
      asOf: string | null;
      stale: boolean;
      sources: (ViewSource)[];
      data: {
        /** The operator-agent badge: proposals the console's engine would show (a port of its generateProposals and visibleProposals, src/lib/nav-badge-view.ts), with up to 20 of their ids for a parity check. */
        agent: {
          /** Present only when every selected instance was counted. */
          count?: number;
          /** Present instead of `count` when only some instances were counted -- a floor, never a total. */
          atLeast?: number;
          proposalIds: (string)[];
          /** One entry per selected instance; `count` absent with a `reason` when it could not be counted. */
          instances: ({
            instanceId: string;
            repository?: string;
            count?: number;
            reason?: string;
          })[];
          reason?: string;
        };
        /** Open inbox items by who must act, from the last GET /v1/inbox classification. */
        inbox: {
          ready?: number;
          needsYou?: number;
          fleet?: number;
          reason?: string;
          /** W1-T5373: the Inbox decision count, the needs-you composite's read through the shared consumer; `needsYou` above stays the proposal-lane count it always was. */
          decisions?: HumanGateCountSummary;
        };
      };
    };
    /** One console-v1 metric (src/lib/analytics-route.ts's `ConsoleV1Metric`); `value` is null, never 0, when not collected. */
    AnalyticsViewMetric: {
      key: "runs.completed" | "tokens.total" | "cache.reuse" | "cost.modeled.usd" | "duration.p50.ms" | "queue.pending";
      class: "observed" | "provider_reported" | "modeled";
      value: number | null;
      notCollectedReason?: string;
    };
    GardenerWorkerCallCounts: {
      assignments: number | null;
      matched: number | null;
      missing: number | null;
      orphan: number | null;
      conflicting: number | null;
      invalid: number | null;
    };
    GardenerWorkerBillingModes: {
      api: number | null;
      subscription: number | null;
      unknown: number | null;
    };
    GardenerWorkerPriceCoverage: {
      reported: number | null;
      unreported: number | null;
    };
    /** Optional gardener-worker-calls-v1 evidence from the existing off-loop ledger union capture, served from cached Analytics without a GET-time ledger scan. Global counters aggregate only repository-scoped gardens; host and fleet gardens are excluded. A match requires the exact validated origin, gardener name and parent pass in the same repository and daemon generation, the same immutable assignment ID, and the same nonempty run and task. Optional raw repository/generation fields must agree. Identical semantic assignment/attempt replays count once even when timestamps differ; conflicting restatements quarantine the identity and cannot create a matched call. Missing parents, assignments or terminal attempts, unobserved assignments, malformed attributed rows and incomplete retained evidence remain gaps. Call observation is neither task success nor proof that a running or interrupted parent completed. These counters never sum dollars or make worker.attempt a canonical monetary producer. Null means unknown. A complete newly captured empty corpus can observe zero; an old source without worker-call capture reports not_collected/missing_capture with null counters and clocks. Optional evidence failure or overflow preserves independent monetary subtotals and ordinary Analytics while refusing complete usage coverage. No raw identities, prompts, tokens, worker envelopes or credentials are public. */
    GardenerWorkerCalls: {
      version: "gardener-worker-calls-v1";
      state: "not_collected" | "partial" | "complete";
      reason: "missing_capture" | "invalid_capture" | "scope_mismatch" | "over_budget" | "incomplete_evidence" | "observed";
      /** Source capture clock, independent of the evidence window and GardenerSpend.materializedAt. */
      observedAt: string | null;
      window: {
        from: string;
        through: string;
      } | null;
      counts: GardenerWorkerCallCounts;
      /** Matched calls with exactly api or subscription billing_mode; every other value is unknown. These are not billed amounts. */
      billingModes: GardenerWorkerBillingModes;
      /** Matched attempts with their own explicit finite nonnegative numeric total_cost_usd are reported, including an explicit zero. Absent, invalid, inherited or differently named prices are unreported. Field presence is neither billed spend nor an invoice; API reported estimates and subscription notional prices remain distinct concepts. */
      priceCoverage: GardenerWorkerPriceCoverage;
      /** Only repository-scoped registered gardens, with bounded public names and no raw join identities. */
      gardens: ({
        name: string;
        counts: GardenerWorkerCallCounts;
        billingModes: GardenerWorkerBillingModes;
        priceCoverage: GardenerWorkerPriceCoverage;
      })[];
    };
    /** Optional cached gardener cost evidence (W1-T8484), scoped to the current daemon generation. Only exact parent passes admit canonical producer receipts. A priced subtotal is distinct from a complete total; absent correlation, prices or retained-corpus coverage stay unknown. Host and fleet gardeners contribute no repository cost. */
    GardenerSpend: {
      version: "gardener-spend-v1";
      state: "not_collected" | "partial" | "complete";
      reason: "missing_registry" | "invalid_registry" | "over_budget" | "missing_materialization" | "scope_mismatch" | "correlation_not_available" | "ledger_unavailable" | "incomplete_evidence" | "priced_receipts";
      observedAt: string | null;
      materializedAt: string | null;
      totalUsd: number | null;
      pricedSubtotalUsd: number | null;
      counts: {
        priced: number | null;
        unpriced: number | null;
        unlinked: number | null;
      };
      window: {
        from: string;
        through: string;
      } | null;
      coverage: {
        retainedCorpus: "not_collected" | "partial" | "complete";
        truncated: boolean | null;
      };
      gardens: ({
        name: string;
        enabled: boolean;
        scope: "repository" | "host" | "fleet";
        totalUsd: number | null;
        pricedSubtotalUsd: number | null;
      })[];
      workerCalls?: GardenerWorkerCalls;
    };
    RepositoryFlowBucket: {
      date: string;
      opened: number | null;
      merged: number | null;
      deliveredTasks: number | null;
      repairedPrs: number | null;
      repairRounds: number | null;
    };
    /** PRs created within the window, including open PRs. Counts require publication-head evidence. */
    RepositoryFlowFirstPass: {
      reason: "missing_initial_head_evidence";
      cohort: number;
      open: number;
      coverage: "complete" | "observed" | "unknown";
      eligible: number;
      passing: number;
      unknown: number;
    };
    /** Milliseconds from an observed required failure to verified green. Unresolved observations are censored. */
    RepositoryFlowRepairLatency: {
      reason: "missing_source" | "invalid_source" | "over_budget" | "write_failed" | null | null;
      observedAt: string | null;
      samples: number;
      censored: number;
      openCensored: number;
      p50Ms: number | null;
      p90Ms: number | null;
      withExactRound: number;
    };
    /** One complete observed open inventory. Reasons can overlap. A null reason count means coverage was unavailable. */
    RepositoryFlowBacklogSample: {
      observedAt: string;
      coveredFrom: string;
      open: number;
      oldestMs: number | null;
      missingCreatedAt: number;
      awaitingReview: number | null;
      requiredRed: number | null;
      conflict: number | null;
      blocked: number | null;
    };
    /** Retained daily open inventories. A null sample is a gap. */
    RepositoryFlowBacklog: {
      reason: "missing_source" | "invalid_source" | "over_budget" | "write_failed" | null | null;
      days: ({
        date: string;
        sample: (RepositoryFlowBacklogSample) | (null);
      })[];
    };
    /** Observed build-producer coverage by delivered PR merge window. Money figures are separate known-priced subtotals. */
    RepositoryFlowEfficiency: {
      reason: "missing_source" | "partial_source" | "over_budget" | null | null;
      receiptsFrom: string;
      deliveredPrs: number | null;
      linkedPrs: number | null;
      unlinkedPrs: number | null;
      linkedReceipts: number | null;
      unlinkedReceipts: number | null;
      pricedReceipts: number | null;
      unpricedReceipts: number | null;
      providerCashUsd: number | null;
      modeledUsd: number | null;
      inputTokens: number | null;
      outputTokens: number | null;
      tokenReceipts: number | null;
    };
    /** Optional cached repository-flow-v1. PR events use GitHub clocks and native structured delivery credit, never worker verdicts. Repair counts are observed retained receipts, not verified historical absence or proof of recovery. Null is unknown, not zero. Source observation clocks are independent of materialization; absent on older producers. */
    RepositoryFlow: {
      version: "repository-flow-v1";
      scope: "repository";
      repository: string;
      state: "reported" | "partial" | "not_collected";
      reason: "missing_source" | "invalid_source" | "over_budget" | null | null;
      materializedAt: string;
      sources: {
        openObservedAt: string | null;
        closedObservedAt: string | null;
        prCorpus: "complete" | "partial" | "unavailable";
        prFreshness: "fresh" | "stale" | "unknown";
        ledgerObservedAt: string | null;
        ledgerCorpus: "observed" | "partial" | "unavailable";
        earliestLedgerAt: string | null;
        latestLedgerAt: string | null;
        observedPrs: number | null;
        observedRepairIdentities: number | null;
      };
      limits: {
        prRows: 100000;
        repairIdentities: 65536;
        publicBytes: 65536;
        evidencePerWindow: 64;
      };
      gaps: (string)[];
      notCollected: {
        firstPass: "initial-head and required-check policy evidence not collected";
        repairLatency: "required-current-head recovery evidence not collected";
        backlog: "historical daily backlog observations not collected";
        efficiency: "delivered-work price and token attribution evidence not collected";
      };
      windows: ({
        days: 7 | 30;
        from: string;
        through: string;
        coverage: {
          opened: "complete" | "observed" | "unknown";
          merged: "complete" | "observed" | "unknown";
          repairs: "observed" | "unknown";
          partialCounts: "observed lower bounds; not complete historical totals";
        };
        firstPass?: RepositoryFlowFirstPass;
        repairLatency?: RepositoryFlowRepairLatency;
        backlog?: RepositoryFlowBacklog;
        efficiency?: RepositoryFlowEfficiency;
        buckets: (RepositoryFlowBucket)[];
        summary: {
          opened: number | null;
          merged: number | null;
          deliveredTasks: number | null;
          repairedPrs: number | null;
          repairRounds: number | null;
          repairReasons: {
            code: number | null;
            flake: number | null;
            infrastructure: number | null;
            conflict: number | null;
            unknown: number | null;
          };
          mergeLatency: {
            unit: "ms";
            samples: number;
            p50Ms: number | null;
            p90Ms: number | null;
            missingCreatedAt: number;
          };
          openAge: {
            unit: "ms";
            censored: true;
            asOf: string | null;
            samples: number;
            oldestMs: number | null;
            missingCreatedAt: number;
          };
        };
        evidence: ({
          prNumber: number;
          url: string;
          kind: "opened" | "merged" | "repair";
          at: string;
        })[];
        evidenceTruncated: boolean;
      })[];
    };
    /** GET /v1/views/analytics (docs/views.md, src/lib/analytics-view.ts; W1-T5055): every instance's console-v1 analytics merged in core. The read-model worker builds it from the `source_snapshot` rows the slow lane's analytics refresh commits per instance, so it answers from them after a restart. One `analytics:<instance>` source per instance: unavailable before its first refresh, stale with phase `failed` when its last refresh failed (the kept snapshot is still merged). The independent gardener source is named `gardener-spend:<instance>` with kind `analytics`. It records the separately committed gardener capture for `instances[].gardenerSpend`. Its own persisted asOf qualifies gardenerSpend without promoting historical Analytics or benchmark completeness. The independent source is unavailable before its first successful capture and is stale with phase `failed` or `behind` when its evidence cannot qualify a current reading. Historical source clocks, historical coverage, benchmark incompleteness and envelope staleness remain independent. Before any independent row exists, legacy embedded spend retains its historical source clock. Once an independent row exists even a failed first capture old embedded success cannot substitute for it. A later failed capture retains the last committed gardener evidence with an explicitly failed source; it does not certify current success. Unknown prices remain unknown. The existing 64-KiB fleet budget reserves monetary data before optional worker-call coverage. */
    AnalyticsView: {
      view: "analytics";
      version: 1;
      generatedAt: string;
      asOf: string | null;
      stale: boolean;
      sources: (ViewSource)[];
      data: {
        modelApprovals?: HostModelApprovalsEvidence;
        /** The counted instances' metrics merged, in catalog order. Sums are summed, `cache.reuse` is the ratio of the summed token terms, and `duration.p50.ms` the median of every instance's runs together; nothing is averaged. `instances` is how many instances had a value. */
        overview: ({
          key: "runs.completed" | "tokens.total" | "cache.reuse" | "cost.modeled.usd" | "duration.p50.ms" | "queue.pending";
          class: "observed" | "provider_reported" | "modeled";
          value: number | null;
          notCollectedReason?: string;
          instances: number;
        })[];
        /** How many instances the overview counts, of how many serve projects; `missing` have no snapshot yet. */
        coverage: {
          counted: number;
          of: number;
          missing: (string)[];
        };
        /** Each instance's own metrics, or a `reason` when it has no snapshot yet. */
        instances: ({
          instanceId: string;
          /** Registry/config identity captured in the persisted snapshot; absent on older snapshots, never guessed from ledger rows. */
          repository?: string;
          metrics?: (AnalyticsViewMetric)[];
          gardenerSpend?: GardenerSpend;
          repositoryFlow?: RepositoryFlow;
          reason?: string;
          details?: AnalyticsStoredDetails;
        })[];
      };
    };
    /** Bounded immutable capture of the serving host's loaded model-approval configuration. capturedAt is the startup observation, not an analytics refresh, permission grant or worker adoption receipt. Expiry is retained for a separate console read-time evaluation. Absent on older producers; a missing or rejected corpus is never a measured empty approval list. */
    HostModelApprovalsEvidence: ({
      version: "host-model-approvals-v1";
      scope: "serving-host";
      sourceKind: "loaded-config";
      capturedAt: string;
      state: "reported";
      approvals: ({
        model: string;
        approvedBy: string;
        approvedAt: string;
        expiresAt?: string;
      })[];
    }) | ({
      version: "host-model-approvals-v1";
      scope: "serving-host";
      sourceKind: "loaded-config";
      capturedAt: string | null;
      state: "unavailable";
      reason: "invalid_source" | "over_budget" | "clock_skew";
    });
    /** Additive analytics-details-v1 transport over matching committed signals and usage rows. Reported is not a freshness verdict; read analytics:<instance> for freshness. Consumers validate the carried projection schemas. Missing/mixed snapshots, unreadable or unsupported bodies and response-budget refusals stay explicitly unavailable, not empty healthy defaults. */
    AnalyticsStoredDetails: ({
      version: "analytics-details-v1";
      state: "reported";
      asOf: string;
      payloadBytes: number;
      signals: {
        version: "console-signals-v1";
        timeSeries: (AnalyticsStoredSeries)[];
        spend: {
          cash: AnalyticsStoredCashSpend;
        };
        routingTelemetry: AnalyticsStoredRouting;
      };
      /** null means usage was not collected; it is not a fabricated zero-cost reading. */
      usage: (null) | (AnalyticsStoredUsage);
    }) | ({
      version: "analytics-details-v1";
      state: "unavailable";
      asOf: string | null;
      reason: string;
    });
    AnalyticsStoredSeries: {
      id: string;
      name: string;
      window: string;
      bucketWidth: string;
      aggregation: string;
      coverage?: "observed" | "not-collected";
      comment?: string;
      points: ({
        t: string;
        value?: number | null;
        gap?: boolean;
        note?: string;
        unpricedRows?: number;
      })[];
    };
    AnalyticsStoredCashSpend: {
      state: "observed" | "not-collected";
      unit: "usd";
      asOf: string | null;
      coverage: string;
      reason?: string;
      windows: ({
        name: "7d" | "30d";
        days: number;
        fromDay: string;
        toDay: string;
        usd: number;
        rows: number;
        unpricedRows?: number;
        complete: boolean;
        reason?: string;
      })[];
    };
    AnalyticsStoredRouting: {
      version: "routing-v1";
      evidenceState: "observed" | "not-collected-in-retained-ledger";
      assignmentsObserved: number;
      terminalResultsObserved: number;
      terminalResultsWithoutAssignment: number;
      assignmentsWithoutTerminalResult: number;
      buckets: ({
        provider: string;
        assignedModel: string;
        taskType: string;
        routingRule: string;
        assignments: number;
        terminalResults: number;
        successes: number;
        failures: number;
        totalTokens: number;
        totalDurationMs: number;
        totalCostUsd: number;
        unpricedCostRows?: number;
        /** Sum of observed API-equivalent prices in USD. */
        notionalCostUsd?: number;
        /** Terminal receipts without an observed API-equivalent price. */
        unpricedNotionalRows?: number;
        fallbackReasons: ({
          reason: string;
          count: number;
        })[];
      })[];
      daily: ({
        day: string;
        terminalResults: number;
        totalTokens: number;
        totalCostUsd: number;
        unpricedCostRows?: number;
        /** Sum of observed API-equivalent prices in USD. */
        notionalCostUsd?: number;
        /** Terminal receipts without an observed API-equivalent price. */
        unpricedNotionalRows?: number;
      })[];
      stepUps: {
        total: number;
        byStep: ({
          step: "implement.step_up" | "fix.step_up";
          count: number;
        })[];
        byTargetModel: ({
          model: string;
          count: number;
        })[];
        byServedArm: ({
          step: "implement.step_up" | "fix.step_up";
          provider: string;
          model: string | null;
          count: number;
        })[];
      };
      preferenceOutcomes: ({
        preferredProvider: string;
        selectedProvider: string;
        selectedModel: string;
        outcome: "kept" | "bypassed";
        reason?: string;
        count: number;
      })[];
    };
    AnalyticsStoredUsage: {
      version: "usage-v1" | "usage-v2";
      asOf: string | null;
      coverage: {
        from: string | null;
        to: string | null;
        note: string;
      };
      subscriptions: ({
        provider: string;
        state: "observed" | "stale" | "not-collected";
        windows: (AnalyticsStoredUsageWindow)[];
      })[];
      cash: {
        unit: "usd";
        state: "observed" | "not-collected";
        coverage: string;
        windows: ({
          name: "1h" | "24h" | "today-utc" | "7d" | "30d";
          usd: number;
          rows: number;
          unpricedRows?: number;
          complete: boolean;
          reason?: string;
        })[];
        byModel24h: ({
          model: string;
          usd: number;
          unpricedRows: number;
        })[];
        series: ({
          hour: string;
          usd: number;
          rows: number;
          unpricedRows: number;
        })[];
      };
      routing: {
        state: "observed" | "not-collected";
        assignmentsObserved: number;
        decisionsObserved: number;
        recent: (AnalyticsStoredUsageAssignment)[];
        aggregates: {
          last24h: AnalyticsStoredUsageAggregate;
          last7d: AnalyticsStoredUsageAggregate;
        };
        experiments: (AnalyticsStoredUsageExperiment)[];
      };
    };
    AnalyticsStoredUsageWindow: {
      name: string;
      kind: "5h" | "weekly" | "other";
      durationMs: number | null;
      usedPercent: number;
      remainingPercent: number;
      limitPercent: number | null;
      resetsAt: string | null;
      asOf: string;
      source: "ledger" | "live-status";
      state: "observed" | "stale";
      burn: {
        lastHourPercent: number | null;
        last24hPercent: number | null;
        ratePercentPerHour: number | null;
      };
      projectedExhaustionAt: string | null;
      exhaustsBeforeReset: boolean | null;
      series: ({
        hour: string;
        usedPercent: number;
        maxUsedPercent: number;
        samples: number;
      })[];
    };
    AnalyticsStoredUsageAssignment: {
      id: string;
      ts: string;
      runId: string | null;
      taskId: string | null;
      lane: string | null;
      requested: {
        model: string;
        effort: string;
      };
      selected: {
        provider: string;
        model: string;
        effort: string;
      };
      rule: string;
      ruleSource: "decision" | "legacy-mode";
      capability: string | null;
      considered: ({
        provider: string;
        model?: string;
        eligible: boolean;
        selected: boolean;
        reason?: string;
      })[];
      headroomPercent: Record<string, number | null>;
      reservePercent: number | null;
      cashWhileSubscriptionHadRoom: boolean;
      assignmentsInRun: number;
      markers: Record<string, string>;
    };
    AnalyticsStoredUsageAggregate: {
      windowHours: number;
      total: number;
      cashWhileSubscriptionHadRoom: number;
      byModel: ({
        provider: string;
        model: string;
        count: number;
        sharePercent: number;
      })[];
      byTier: ({
        tier: string;
        count: number;
        sharePercent: number;
      })[];
      byRule: ({
        rule: string;
        count: number;
        sharePercent: number;
      })[];
      byProvider: ({
        provider: string;
        count: number;
        sharePercent: number;
      })[];
      rows: ({
        provider: string;
        model: string;
        tier: string;
        rule: string;
        count: number;
      })[];
    };
    AnalyticsStoredUsageExperiment: {
      trialId?: string;
      trialArm?: string;
      reason?: string;
      reasonFull?: string;
      reasonState?: "observed" | "not-collected" | "too-large";
      reasonAsOf?: string;
      marker: string;
      value: string;
      provider: string;
      model: string;
      runs: number;
      assignments: number;
      terminals: number;
      successes: number;
      successRatePercent: number | null;
      meanAssignmentsPerRun: number;
      meanDurationMs: number | null;
      costUsd: number;
      unpricedTerminals: number;
      meanCostPerTerminalUsd: number | null;
    };
    /** GET /v1/views/read-model (docs/views.md): the Phase 1 read model's own status, one body per serve, materialized by the read-model worker (src/lib/read-model-worker.ts). Each instance's `ledger:<instance>` source is re-judged at request time, so a stalled projector reads stale. */
    ReadModelStatusView: {
      view: "read-model";
      version: 1;
      generatedAt: string;
      asOf: string | null;
      stale: boolean;
      sources: (ViewSource)[];
      data: {
        instances: ({
          instance: string;
          /** The instance DB's committed projector transaction count. */
          generation: number;
          lease: "held" | "elsewhere" | "none";
          /** pid@host of another serve holding the writer lease. */
          heldBy?: string;
          /** Rows stamped more than five minutes past their ingest time. */
          quarantined: number;
          reason?: string;
        })[];
        /** Each shadowed view's diff counters and cutover readiness (src/lib/view-shadow.ts); absent before the first sample. */
        shadow?: (ViewShadowReadiness)[];
      };
    };
    /** One view's shadow comparator counters. `ready` needs zero `real` diffs sustained for a day and a day of continuous sampling since the last one: at least one sample per minute for every key the streak sampled (the shadow driver's cadence), raised to 3 x requests-per-day samples when measured traffic is higher (the rule of three). */
    ViewShadowReadiness: {
      view: string;
      /** The current producer contract these counters qualify; older generations remain archived, not counted. */
      qualificationGeneration?: string;
      /** Samples refused because either matched producer or source was not ready. */
      skipped?: number;
      lastSkippedMs?: number;
      lastSkipReason?: string;
      requests: number;
      firstRequestMs: number | null;
      samples: number;
      diffs: {
        legacy_horizon: number;
        timing: number;
        dedupe: number;
        real: number;
      };
      streakSamples: number;
      streakSinceMs: number | null;
      lastRealMs: number | null;
      /** Keys sampled since the streak began; each owes a day of samples. */
      keys: number;
      requestsPerDay: number | null;
      requiredSamples: number | null;
      ready: boolean;
      reason: string;
    };
    CodeHealthView: {
      view: "code-health";
      version: 1;
      generatedAt: string;
      asOf: (string) | (null);
      stale: boolean;
      sources: (ViewSource)[];
      data: CodeHealthViewData;
    };
    CodeHealthViewData: {
      version: "code-health-view-v1";
      /** all, or a configured owner/repository */
      repository: string;
      expectedRepositories: (string)[];
      unresolvedInstances: (string)[];
      repositories: ({
        repository: string;
        snapshotId: (string) | (null);
        state: "measured" | "partial" | "stale" | "not_collected" | "unavailable" | "unauthorized" | "rate_limited";
        summary: ({
          met: number;
          assessed: number;
          expected: number;
          healthy: (boolean) | (null);
        }) | (null);
        urgentFindings: {
          value: (number) | (null);
          precision: "exact" | "at_least" | "unavailable";
          /** The measured CodeQL scope; this is not a comprehensive security assessment. */
          scope: string;
        };
        measuredAt: (string) | (null);
        analyzedSha: (string) | (null);
        currentSha: (string) | (null);
        freshness: "fresh" | "stale" | "unavailable";
        lastAttemptAt: (string) | (null);
        nextCheckDueAt: (string) | (null);
        collection: ({
          state: "none";
        }) | ({
          state: "failed";
          startedAt: string;
          finishedAt: string;
          snapshotId: (string) | (null);
          reason: string;
          failureKind?: "unauthorized" | "rate_limited" | "unavailable";
        }) | ({
          state: "unavailable";
          reason: string;
        });
        reason: (string) | (null);
        sourceClocks: ({
          kind: string;
          state: "complete" | "partial" | "stale" | "not_collected" | "unavailable";
          measuredAt: (string) | (null);
          analyzedSha: (string) | (null);
        })[];
      })[];
      snapshotId: (string) | (null);
      isCurrentSnapshot: (boolean) | (null);
      assessment: ({
        version: "code-health-v1";
        repository: string;
        analyzedSha: string;
        currentSha: string;
        baselineSha: (string) | (null);
        policyVersion: string;
        observedAt: string;
        nextDueAt: (string) | (null);
        state: "measured" | "partial" | "stale" | "not_collected" | "unavailable";
        sources: ({
          id: string;
          kind: string;
          required: boolean;
          state: "complete" | "partial" | "stale" | "not_collected" | "unavailable";
          analyzedSha: (string) | (null);
          observedAt: (string) | (null);
          scopeHash: (string) | (null);
          toolVersion: (string) | (null);
          rulesVersion: (string) | (null);
          configHash: (string) | (null);
          baseline: ({
            sha: string;
            scopeHash: string;
            toolVersion: string;
            rulesVersion: string;
            configHash: string;
          }) | (null);
          exclusions: (string)[];
          reason: (string) | (null);
        })[];
        checks: ({
          id: string;
          category: "maintainability" | "security" | "reliability" | "tests";
          state: "met" | "not_met" | "not_measured";
          sourceIds: (string)[];
          reason: string;
        })[];
        findings: ({
          fingerprint: string;
          sourceId: string;
          severity: "critical" | "high" | "medium" | "low";
          category: string;
          status: "new" | "existing" | "unknown";
          path: string;
          title: string;
          effortMinutes: (number) | (null);
          estimateKind: ("modeled") | (null);
        })[];
        summary: {
          met: number;
          assessed: number;
          expected: number;
          healthy: (boolean) | (null);
        };
      }) | (null);
      improvementFollowUp: (CodeHealthImprovementFollowUp) | (null);
      findingCount: (number) | (null);
      urgentFindings: {
        value: (number) | (null);
        precision: "exact" | "at_least" | "unavailable";
        /** The measured CodeQL scope; this is not a comprehensive security assessment. */
        scope: string;
      };
      opportunities: ({
        id: string;
        snapshotId: string;
        repository: string;
        proposalId: string;
        ruleId: string;
        title: string;
        consequence: string;
        expectedResult: string;
        acceptanceIdeas: (string)[];
        uncertainty: (string)[];
        mayPlan: boolean;
        /** Total stable findings in this group; evidence entries may be paged. Effort estimates describe the whole group. */
        evidenceCount: number;
        evidence: ({
          fingerprint: string;
          sourceId: string;
          scanId: string;
          analyzedSha: (string) | (null);
          observedAt: (string) | (null);
          severity: "critical" | "high" | "medium" | "low";
          title: string;
          path: string;
        })[];
        effortMinutes: (number) | (null);
        estimateKind: ("modeled") | (null);
        relatedWork: ({
          repository: string;
          proposalId: string;
          taskId?: string;
          prUrl?: string;
          threadId?: string;
        })[];
      })[];
      relatedWorkState: "reported" | "partial" | "stale" | "unavailable" | "not_collected";
      relatedWorkAsOf: (string) | (null);
      relatedWorkReason: (string) | (null);
      /** Current source evidence can support a planning conversation; this does not approve, file or execute work. */
      planningAvailable: boolean;
      freshness: "fresh" | "stale" | "unavailable";
      page: {
        nextCursor: (string) | (null);
      };
    };
    /** GET /v1/views/repositories (docs/views.md, src/lib/repositories-view.ts): the repository portfolio across every instance serve holds, in one body. Each instance's `summary` IS its GET /v1/i/<instance>/repos/summary body, computed by the read-model worker from that instance's projected `repo_row` table; `projects` precomputes the console's grouping and its "worst is <repo>" line. Dark until state/read-model/switches.json sets `repositories` to `serve`. Version 2 carries no clock stamp in `data`: each summary's `generated_at` is its `repositories:<instance>` source's `asOf`, so the ETag moves only when the content does. */
    RepositoriesView: {
      view: "repositories";
      version: 2;
      generatedAt: string;
      asOf: string | null;
      stale: boolean;
      /** A `ledger:<instance>` and a `repositories:<instance>` source per instance. */
      sources: (ViewSource)[];
      data: {
        /** One entry per instance serve published, in its order; `summary` absent with a `reason` until its first recompute. */
        instances: ({
          instanceId: string;
          summary?: RepositoriesSummary;
          /** Why `summary` is absent, or (beside a summary) why the last recompute failed and the summary shown is older. */
          reason?: string;
        })[];
        /** Registry projects in first-seen order. A repository the registry names no project for is its own project, named after the repository. */
        projects: (RepositoriesProject)[];
        /** Present when the registry could not be read, so every repository is its own project. */
        projectsReason?: string;
        /** Present with empty arrays before serve has published the repository sources. */
        reason?: string;
      };
    };
    /** One instance's GET /v1/i/<instance>/repos/summary body (RepoDashboardResult) without its `generated_at`, which the view's `repositories:<instance>` source carries as `asOf`. */
    RepositoriesSummary: {
      source: "managed-repos" | "instance-registry" | "instance-registry+managed-repos";
      registry?: {
        state: "verified" | "unavailable";
        reason?: string;
      };
      repos: (RepoDashboardEntry)[];
    };
    /** One project of the repositories view, with the repository whose state is worst. */
    RepositoriesProject: {
      project: string;
      /** References into `data.instances[].summary.repos` by `id`. */
      repos: ({
        /** Canonical owner/repo; the instance name when neither the registry nor serve names its repository. */
        id: string;
        reponame: string;
        instanceId: string;
        state: RepositoryState;
      })[];
      /** The FIRST repository holding the project's worst state (never an average). */
      worst: {
        state: RepositoryState;
        repoId: string;
        repoName: string;
      };
    };
    /** How far a repository's figures can be trusted, worst first: `unavailable` (no summary), `stale` (the last recompute failed; the summary shown is older), `unknown` (computed, no ledger), `verified`. The console's RepoHealthStatus. */
    RepositoryState: "unavailable" | "stale" | "unknown" | "verified";
    /** GET /v1/views/instances (docs/views.md, src/lib/instances-view.ts; W1-T5056): ONE instance list saying what this serve serves. One entry per instance any list names (the repo registry, the host registry, the read-model worker's mounts), with its registry project and repo, whether serve mounts and projects it, a liveness band, its read-model lease, and the views and writes serve answers for it. `drift` names every disagreement. GET /v1/registry answers as a projection of this body while it serves. Dark until state/read-model/switches.json sets `instances` to `serve`. No clock in `data`: `liveness.since` is the newest daemon row's own time. */
    InstancesView: {
      view: "instances";
      version: 1;
      generatedAt: string;
      asOf: string | null;
      stale: boolean;
      sources: (ViewSource)[];
      data: {
        instances: ({
          id: string;
          /** A live row of the repo registry. */
          registered: boolean;
          project?: string;
          /** `owner/name` on GitHub. */
          repo?: string;
          mode?: "live" | "shadow";
          /** `/v1/i/<id>`. */
          prefix: string;
          /** Projected by this serve with its state dir mounted; false is "recreate serve to mount it". */
          served: boolean;
          /** Present only when registered and not served: the operator action that mounts it. */
          mountAction?: string;
          /** A band over the newest projected `daemon.*` row: `down` past the fleet's stale-heartbeat bound (or a quiet-mode pulse's, whichever is longer), `unknown` before any. */
          liveness: {
            state: "up" | "down" | "unknown";
            since?: string;
          };
          readModel: {
            lease: "held" | "elsewhere" | "none";
          };
          /** Optional version-one current contract observation (W1-T10430), bound to this registered repository, instance, prefix and held projector lease. The matching named source has its own observation clock and existing inbox-store freshness budget, independent of ledger health. Missing or unavailable evidence is not write readiness; neither is observed evidence permission for an individual reply. Server checks remain authoritative. */
          inboxCapabilityEvidence?: {
            version: 1;
            qualificationGeneration: string;
            source: string;
            state: "observed" | "unavailable";
            instance: string;
            repository?: string;
            prefix: string;
          };
          capabilities: {
            views: (string)[];
            /** Under `prefix`, e.g. `control/pause`. */
            writes: (string)[];
            /** Routes only core answers */
            coreOnly?: (string)[];
            /** Whether the instance conversation writes (`inbox/thread/reply`, `inbox/thread/read`) are usable; `read-only` names why in `reason` (an old daemon without the contract). */
            inbox?: {
              mode: "read-write" | "read-only";
              reason?: string;
            };
          };
        })[];
        hostRegistry: "in_sync" | "drifted" | "unreadable" | "malformed";
        drift?: {
          hostOnly: (string)[];
          repoOnly: (string)[];
          /** Registered but not served. */
          unmounted: (string)[];
          /** Served but in no repo registry row. */
          unregistered: (string)[];
        };
        /** The repo registry's refusal code; GET /v1/registry answers 503 with it. */
        registryError?: string;
      };
    };
    /** W1-T8825: who sent an inbox item - the producer id (a machine-judge item's filer family, else the proposal id's kind) and its fixed display name (src/lib/inbox-owner.ts). Never a proposal id. */
    InboxSender: {
      kind: string;
      name: string;
    };
    /** Snapshot-owned attention from the SAME validated persisted census as this lane item, not live thread coherence or write authority. Observed requires complete matching public scope and key; unknown omits attention and identity. Partial/missing/invalid evidence stays unknown. Lane counts are unchanged; countSemantics does not certify current human decisions. */
    InboxSnapshotAttention: ({
      state: "observed";
      coverage: "complete";
      countSemantics: "observed_snapshot_not_verified";
      /** Exact public repository of an observed snapshot. */
      repository: string;
      /** Exact public instance of an observed snapshot. */
      instance: string;
      snapshotKey: string;
      attention: "decision" | "reply" | "in_progress" | "history" | "awaiting_daemon";
      waitingOn: "operator" | "daemon";
    }) | ({
      state: "unknown";
      coverage: "partial" | "unavailable";
      countSemantics: "observed_snapshot_not_verified";
    });
    /** W1-T18005: where the operator's approval of this item stands while it is not filed yet. `queued`, `running` and `waiting` need nothing from the operator; `returned` was handed back and asks them again. */
    InboxApprovalProgress: {
      state: "queued" | "running" | "waiting" | "returned";
      approvedAt: string;
      /** How many tries ended without filing. */
      tries: number;
      nextTryAt?: string;
      /** Why the last try did not file it. */
      reason?: string;
    };
    /** One item of the `inbox` view (src/lib/inbox-view.ts): GET /v1/inbox's item for its section, unchanged. A `needsYou` item adds the `lane` it sits in; a `fleet` item is InboxFleetItem. */
    InboxViewItem: {
      snapshotAttention?: InboxSnapshotAttention;
      /** Why the previous keep decision lapsed after a material state change. */
      keptChanged?: string;
      approval?: InboxApprovalProgress;
      from?: InboxSender;
      /** When the item arrived (RFC 3339 UTC), from a recorded instant (a ruling's judged_at, else the first time the inbox classified it); null only when neither exists. */
      receivedAt?: string | null;
      /** The latest stored instant among receivedAt, the item's reframe/decline/restore rows and its thread's newest message (RFC 3339 UTC, never earlier than receivedAt). */
      lastActivityAt?: string | null;
      /** The key a console groups a sender's items into one thread by (equal to from.kind). */
      groupKey?: string;
      proposalId: string;
      summary?: string;
      plain?: PlainInboxMessage;
      recommendation?: InboxRecommendation;
      stampLine?: string;
      draftedTasks?: (InboxDraftedTask)[];
      spawnedAt?: string;
      reasons?: (InboxPredicateFailure)[];
      reason?: string;
      lane?: "ready" | "drafting" | "notReady" | "declined";
      decision?: "file" | "merge";
      /** A not-ready item's classified state (W1-T5340). */
      state?: "not_ready" | "deferred_with_trigger";
      /** The unfired trigger holding a `deferred_with_trigger` proposal (src/lib/inbox.ts's `ProposalTrigger`). */
      trigger?: {
        description: string;
        fired: boolean;
      };
      /** How the operator resolves a not-ready or deferred proposal (W1-T5340). */
      resolution?: {
        method: "POST";
        path: "/v1/inbox/reframe";
        fields: {
          proposalId: string;
        };
      };
      /** When the operator recorded the current keep decision; present in the kept section. */
      keptAt?: string;
      /** W1-T8831 -- when the operator archived this item (RFC 3339 UTC); present while archived, in the `archived` section only. */
      archivedAt?: string;
      /** W1-T8831 -- when this item's snooze ends (RFC 3339 UTC); present while snoozed, in the `snoozed` section only. */
      snoozedUntil?: string;
      /** A `needsYou` item's shared ASK/RECORD classification (src/lib/ask-classification.ts, W1-T5340). */
      classification?: "ASK" | "RECORD";
    };
    /** Where one page of a paged view sits (docs/views.md, design D9). `next` is the next page's `cursor`, absent on the last; every page's body stays under 64 KiB. */
    ViewPage: {
      index: number;
      of: number;
      /** Items across every page of this key's filter. */
      total: number;
      next?: string;
    };
    /** GET /v1/views/inbox?section=<s>[&cursor=<opaque>] (docs/views.md, src/lib/inbox-view.ts): one page of one inbox section, materialized by serve's slow lane on its cadence with no reader, so a read answers from memory. Every page carries every lane's counts. Dark until state/read-model/switches.json sets `inbox` to `serve`. */
    InboxView: {
      view: "inbox";
      version: 1;
      generatedAt: string;
      asOf: string | null;
      stale: boolean;
      /** `inbox-store:core`: when the slow lane last classified. */
      sources: (ViewSource)[];
      data: {
        /** One completed classification, reused by every section, continuation and attention census. */
        snapshotKey?: string;
        section: "needsYou" | "ready" | "drafting" | "notReady" | "declined" | "fleet" | "archived" | "snoozed" | "kept";
        items: (InboxViewItem)[];
        counts: InboxCounts;
        page: ViewPage;
      };
    };
    /** GET /v1/views/feedback[?status=<s>][&cursor=<n>] (docs/views.md, src/lib/feedback-view.ts): one page of GET /v1/feedback's entries, all or one status, materialized by serve's slow lane. An entry whose proposal PR merged reads `accepted` (projected; the view writes nothing). Dark until state/read-model/switches.json sets `feedback` to `serve`. */
    FeedbackView: {
      view: "feedback";
      version: 1;
      generatedAt: string;
      asOf: string | null;
      stale: boolean;
      /** `feedback-store:core`: when the slow lane last read the entries. */
      sources: (ViewSource)[];
      data: {
        status: "all" | "new" | "grilling" | "proposed" | "accepted" | "rejected" | "answered";
        entries: (FeedbackEntry)[];
        counts: {
          total: number;
          byStatus: Record<string, number>;
        };
        page: ViewPage;
      };
    };
    /** GET /v1/views/workstreams (docs/views.md, src/lib/workstreams-view.ts; W1-T5050, P4-T11): the operator activity page as one body across instances. Each entry is what GET /v1/operator-activity answers for that instance, built by the same function in the read-model worker from the projector's `activity_ring` (the newest rows of any step) plus the instance checkout's plan. Rebuilt on a ring insert, a plan change or a GitHub snapshot re-save, debounced 1 s. Dark until state/read-model/switches.json sets `workstreams` to `serve`. */
    WorkstreamsView: {
      view: "workstreams";
      version: 1;
      generatedAt: string;
      asOf: string | null;
      stale: boolean;
      sources: (ViewSource)[];
      data: {
        instances: ({
          instance: string;
          activity: OperatorActivityResult;
        })[];
      };
    };
    /** GET /v1/views/host (docs/views.md, src/lib/host-view.ts; W1-T5053, P4-T14): the console's /host page in one read. Each part is the body its route answers, built by the same function: `control` GET /v1/control/status, `accountUsage` GET /v1/account-usage without its `*AgeMs` fields, `providerRouting` GET /v1/provider-routing, `skills` GET /v1/skills's list, `selfMeasurement` GET /v1/self-measurement. `gauges` are the exact disk and REST rate-limit readings (the `now` view carries them as bands). Built in the read-model worker's view thread at most once a minute, the rate limit and the measurement union read asynchronously. The view writes nothing; the credit-state edge is ledgered by the slow lane. Dark until state/read-model/switches.json sets `host` to `serve`. */
    HostView: {
      view: "host";
      version: 1;
      generatedAt: string;
      asOf: string | null;
      stale: boolean;
      sources: (ViewSource)[];
      data: {
        control: FleetControlStatus;
        accountUsage: AccountUsageSnapshot;
        providerRouting: ProviderRoutingStatus;
        skills: (SkillEntry)[];
        selfMeasurement: (SelfMeasurementRows) | (SelfMeasurementUnreadable);
        gauges: {
          /** statfs `bavail * bsize` of core's state dir, exact. */
          diskFreeBytes?: number;
          /** `gh api rate_limit`'s `resources.core.remaining`, exact. */
          rateLimitRemaining?: number;
          /** Why a gauge is absent, per gauge. */
          reasons?: Record<string, string>;
        };
      };
    };
    /** GET /v1/views/actions (docs/views.md, src/lib/actions-view.ts; W1-T5052, P4-T13): the actions page as one body across instances. Each entry is what GET /v1/action-results answers, unfiltered, for that instance, built by the same function in the read-model worker from the projector's `external_effect.reconciled` facts. Rebuilt when such a fact is applied. Dark until state/read-model/switches.json sets `actions` to `serve`. */
    ActionsView: {
      view: "actions";
      version: 1;
      generatedAt: string;
      asOf: string | null;
      stale: boolean;
      sources: (ViewSource)[];
      data: {
        instances: ({
          instance: string;
          results: ExternalActionResultsEnvelope;
        })[];
      };
    };
    /** GET /v1/views/changes[?day=&instance=] (docs/views.md, src/lib/changes-view.ts; W1-T19199): what merged in each repository over the last days, sorted by rule from the saved closed pull requests. Merged only: it does not say whether a change is live. Built in the read-model view thread, with no GitHub or ledger read. */
    ChangesView: {
      view: "changes";
      version: 1;
      generatedAt: string;
      asOf: string | null;
      stale: boolean;
      /** One `github:<instance>` source per repository; its asOf is when its closed list was last seen. */
      sources: (ViewSource)[];
      data: (ChangesOverview) | (ChangesDay);
    };
    /** The body with no query, one entry per instance that names a repository and a board root. */
    ChangesOverview: {
      /** The first instant kept */
      from: string;
      repositories: (({
        instance: string;
        repository: string;
        state: "ok";
        /** One entry per UTC hour with a merge, newest first. */
        hours: ({
          hour: string;
          kinds: {
            change?: number;
            upkeep?: number;
            plan?: number;
            dependencies?: number;
          };
          /** Changes of kind `change` per scope that a title names. */
          areas?: Record<string, number>;
          /** Changes of kind `change` whose title names no scope. */
          noArea?: number;
        })[];
        /** Changes whose title reads without knowing the code, newest first, at most 4 per half UTC day, one per area first. */
        plain: ({
          number: number;
          plainTitle: string;
          area?: string;
          mergedAt: string;
        })[];
        /** Merges that by their own account repair or take back an earlier pull request, newest first. */
        repairs: (ChangeRow)[];
        unchecked: (ChangeRow)[];
        /** One entry per finished UTC day with a merge, newest first. The whole text is in that day's body. */
        written?: ({
          day: string;
          /** As in `ChangesWrittenDay`. */
          state: "waiting" | "nothing" | "failed" | "unreadable" | "written";
          /** Only for `unreadable`. */
          reason?: string;
          headline?: string;
          cited?: number;
          changes?: number;
        })[];
      }) | ({
        instance: string;
        repository: string;
        state: "unavailable";
        reason: string;
      }))[];
    };
    /** Every merge of one repository in one UTC day, newest first. */
    ChangesDay: {
      instance: string;
      repository: string;
      day: string;
      changes: (ChangeRow)[];
      /** Only on a finished day. */
      written?: ChangesWrittenDay;
    };
    /** The text a small model wrote about one finished day (src/lib/changes-summary.ts; W1-T19254), or why there is none. `waiting`: not written yet. `nothing`: only upkeep and plan records merged. `failed`: the calls gave no usable text or reached the cost limit. `unreadable`: a file is stored that holds no whole text. */
    ChangesWrittenDay: ({
      state: "waiting" | "nothing" | "failed";
    }) | ({
      state: "unreadable";
      reason: string;
    }) | ({
      state: "written";
      headline: string;
      themes: ({
        title: string;
        what: string;
        prs: (number)[];
        impact: "noticeable" | "internal";
      })[];
      /** What a person can try or look at to see that a change works. */
      check: ({
        do: string;
        why: string;
        prs: (number)[];
      })[];
      /** How many of the day's changes the text names. */
      cited: number;
      /** The day's merges of kind `change`. */
      changes: number;
    });
    ChangeRow: {
      number: number;
      title: string;
      kind: "change" | "upkeep" | "plan" | "dependencies";
      area?: string;
      taskId?: string;
      mergedAt: string;
      author?: string;
      /** The title's readable part; absent when it holds a code name or was cut too short. */
      plainTitle?: string;
      /** The earlier pull request of this repository that this one names as the cause of what it fixes or takes back. */
      repairs?: number;
      /** Quoted from the pull request, its opening sentences (`text`) or its first acceptance claim (`promise`). */
      summary?: {
        from: "text" | "promise";
        text: string;
      };
      /** The author's own sentences that say something was not checked. */
      unchecked?: (string)[];
    };
    /** GET /v1/views/agent?instance=&part= (docs/views.md, src/lib/agent-view.ts; W1-T5051, P4-T12): the agent pages' reads as one materialized body per (instance, part). Each part's `body` is what its route answers for that instance, computed by the route's own readers over the instance's `panel.*` facts in the read-model worker, from a fold persisted per instance and advanced one bounded chunk per pass. `proposals` is core's one proposal engine (the nav badge's) over the instance's committed analytics snapshot; without one it carries a `reason`, never an empty list. Dark until state/read-model/switches.json sets `agent` to `serve`. */
    AgentView: {
      view: "agent";
      version: 1;
      generatedAt: string;
      asOf: string | null;
      stale: boolean;
      sources: (ViewSource)[];
      data: {
        instance: string;
        part: "proposals" | "history" | "settings" | "experiments" | "delegations" | "follow-ups" | "promotions" | "actions" | "consequences" | "intent-plans";
        /** The instance's `owner/name`, when serve names one. */
        repository?: string;
        /** The part's route body: proposals = AgentProposals; history = GET /v1/operator-agent/proposals; settings = GET /v1/operator-agent/settings; experiments, delegations, follow-ups, promotions, actions, consequences and intent-plans = the GET of that name under /v1/operator-agent/. */
        body: (AgentProposals) | (OperatorAgentProposalList) | (OperatorAgentSettingsResult) | (OperatorAgentExperimentList) | (DelegationProfileList) | (FollowUpList) | (OperatorAgentPromotionList) | (OperatorAgentActionList) | (OperatorAgentPendingConsequenceRead) | (IntentPlanList);
        /** The settings part only, when the instance names a repository: GET /v1/operator-agent/settings?repository=<repository>. */
        scoped?: OperatorAgentSettingsResult;
      };
    };
    /** GET /v1/views/incidents (docs/views.md, src/lib/incidents-view.ts; W1-T5054, P4-T15): the console's /incidents page as one body across instances. `store` is GET /v1/incidents' list (or the reason it answers 503), re-read when the store file's fingerprint moves. Each instance's `emergency.active` is GET /v1/operator-agent/emergency/status's `active`, computed by the same function over the agent view's persisted `panel.*` fold. `liveness` is a band over the newest projected `daemon.*` row, never the raw heartbeat time. Dark until state/read-model/switches.json sets `incidents` to `serve`. */
    IncidentsView: {
      view: "incidents";
      version: 1;
      generatedAt: string;
      asOf: string | null;
      stale: boolean;
      sources: (ViewSource)[];
      data: {
        store: ({
          state: "ok";
          incidents: (IncidentRecord)[];
        }) | ({
          state: "unavailable";
          /** `malformed` or `unreadable`, as GET /v1/incidents' 503 names it. */
          reason: string;
        });
        instances: ({
          instance: string;
          emergency: {
            active: (EmergencyStop)[];
          };
          /** A band over the newest projected `daemon.*` row: `down` past the fleet's stale-heartbeat bound (or a quiet-mode pulse's, whichever is longer), `unknown` before any. */
          liveness: {
            state: "up" | "down" | "unknown";
            since?: string;
          };
        })[];
      };
    };
    /** The agent view's `proposals` part (W1-T5051): the proposals core's engine generates for the instance from its committed analytics snapshot and its operator-agent history, not terminal in that history and at or above its repository's confidence threshold, highest confidence first. Either `proposals` or `reason`. */
    AgentProposals: {
      proposals?: ({
        proposalId: string;
        category: string;
        signal: string;
        confidence: number;
      })[];
      recordVersion?: "operator-agent-records-v1";
      /** W1-T9244 additive detail coverage in the same order as proposals. Generated recommendations are observations from the sole native ranking evaluation, never registered ledger history. Interpret detail freshness together with the envelope sources and stale flag. Unknown details stay explicit. */
      records?: ({
        proposalId: string;
        detail: (AgentGeneratedRecommendation) | ({
          state: "unavailable";
          reason: string;
        });
        durable: ({
          state: "unregistered";
        }) | ({
          state: "registered";
          source: "ledger";
          createdAt: string;
          status: "pending" | "accepted" | "rejected" | "expired";
        });
      })[];
      /** Bounds apply before publication (100 ranks, 64 KiB including identity reserve). A capped detail remains unavailable beside its rank; an over-budget rank set is refused with reason and published=0. Counts describe detail coverage, not healthy outcomes, probability or proof of an empty engine. */
      coverage?: {
        ranked: number;
        published: number;
        complete: number;
        unavailable: number;
        capped: number;
      };
      /** Why generation or publication was refused, including missing, malformed or over-budget sources. */
      reason?: string;
    };
    AgentGeneratedRecommendation: {
      state: "reported";
      kind: "generated-recommendation";
      observationId: string;
      repository: string;
      instanceId: string;
      proposalText: string;
      reasoning: string;
      observedAt: string;
      /** The rank confidence is the existing heuristic, not a calibrated probability or an approval grant. */
      scoreKind: "native-heuristic";
      evidence: ({
        key: string;
        value: number;
        unit: "count" | "tokens" | "tokens/run" | "ms" | "ratio";
        source: string;
        observedAt: string;
        freshness: "fresh";
        window: {
          start: string;
          end: string;
        } | null;
      })[];
      /** Named unknowns, including source window, independent samples, causation, cost, savings and consent. */
      unavailable: (string)[];
    };
    /** GET /v1/views/needs-you (docs/views.md, src/lib/needs-you-view.ts): a view of views (P4-T08). Serve recomposes it from the bodies it holds, every instance's `now` and the `inbox` view's `section=needsYou` page, whenever one moves; it reads no store. An input with no usable body is absent with a reason, never zero. Dark until state/read-model/switches.json sets `needs-you` to `serve`. */
    NeedsYouView: {
      view: "needs-you";
      version: 1;
      generatedAt: string;
      asOf: string | null;
      stale: boolean;
      /** The union of the inputs' sources, by name. A missing input adds an `unavailable` `read-model:<now|inbox>@<instance>` source carrying the reason. */
      sources: (ViewSource)[];
      data: {
        /** W1-T5340: every source's human gates, classified ASK/RECORD by the shared classifier, with each unavailable or partial source named rather than counted as zero. */
        humanGates?: HumanGateProjection;
        /** W1-T5373, the composite's header count, read from `humanGates` through the shared consumer. */
        needsYou?: HumanGateCountSummary;
        /** Every present instance's open decisions, newest `askedAt` first (undated last). */
        decisions: (NowDecision)[];
        /** The `inbox` view's `section=needsYou` first page; absent with `reasons.inbox`. */
        inbox?: {
          items: (InboxViewItem)[];
          counts: InboxCounts;
          page: ViewPage;
        };
        /** Every instance the read model reported or holds a `now` body for, by name. One whose `now` body is missing (or not version 3) carries `reason` and no counts or actions. */
        instances: ({
          instance: string;
          reason?: string;
          counts?: {
            decisions: number;
            decisionsMore: number;
            actions: number;
          };
          actions?: (NowAction)[];
          decisionsReasons?: {
            grill?: string;
            task_question?: string;
          };
        })[];
        /** Why a top-level input is absent. */
        reasons?: {
          inbox?: string;
          instances?: string;
        };
      };
    };
    /** GET /v1/views/now?instance=<id> (docs/views.md, src/lib/now-view.ts): everything the console's /now renders for ONE instance. The board is the legacy derivation over the read model's full fact history; `groups` precomputes the console's groupBoard; `actions` carries structured strikes; `health` is the selected instance's own host probe. Dark until state/read-model/switches.json sets `now` to `serve`. Version 2 carries no clock stamp and no now-relative value in `data` (the envelope's `generatedAt` and each source's `asOf` do), so the ETag moves only when the content does. A consumer derives a duration ("running for 12 min") from an absolute field such as a task's `startedAt`. Version 3 (P4-T08) replaced `questions` (a count) with `decisions[]`: each open decision with the route that answers it. */
    NowView: {
      view: "now";
      version: 3;
      generatedAt: string;
      asOf: string | null;
      stale: boolean;
      /** `ledger:<i>`, `github:<i>` (the persisted open-PR snapshot), `plan:<i>` and `host-probe:<i>`. */
      sources: (ViewSource)[];
      data: {
        instance: string;
        board: {
          opsCatalog?: OpsCatalogState;
          counts: {
            running: number;
            queued: number;
            blocked: number;
          };
          spendTodayUsd: number;
          /** `tasks` carries every running, needs-you and blocked task and the newest `limit` queued ones; `groups` names them all. */
          taskProjection: {
            complete: boolean;
            returned: number;
            limit: number;
            total: number;
          };
          tasks: (NowTask)[];
          /** Task ids in the console's groupBoard order; each task is in exactly one group. */
          groups: {
            running: (string)[];
            needsYou: (string)[];
            blocked: (string)[];
            queued: (string)[];
          };
        };
        prQueue: {
          complete: boolean;
          unavailableReason?: string;
          rows: ({
            prNumber: number;
            prUrl: string;
            title: string;
            taskId?: string;
            disposition: string;
            queueClass: "actionable" | "active" | "ready-held" | "waiting" | "unknown";
            held: boolean;
            /** The PR head's remudero-review state from the board snapshot; absent from bodies built before it was projected. */
            reviewState?: "success" | "failure" | "pending" | "none" | "unreadable" | "not-applicable";
          })[];
        };
        /** Blocked PRs and merge holds, most urgent tone first. */
        actions: (NowAction)[];
        recent: {
          entries: (RecentActivityEntry)[];
          /** Exact merges today (UTC), one per task and pull request, over full history. */
          mergedToday: {
            count: number;
            day: string;
          };
        };
        /** The selected instance's own host probe; a gauge it could not read is absent, named in `reasons`. The probe's sample time is the `host-probe:<i>` source's `asOf`. Each gauge is rounded down to two significant figures (exact below 100). */
        health: {
          diskFreeBytes?: number;
          rateLimitRemaining?: number;
          /** The daemon's poll liveness. `polling` while a `daemon.*` row is under 5 min old; `silent` otherwise, with `at` the last poll's own time (absent when the live ledger has none). `at` stops moving while the daemon is silent, so a consumer ages it itself. */
          daemon: {
            state: "polling" | "silent";
            at?: string;
            reason?: string;
          };
          reasons?: Record<string, string>;
        };
        /** Every open decision for this instance, newest first, at most 50 (src/lib/now-decisions.ts). */
        decisions: (NowDecision)[];
        /** How many open decisions past the cap `decisions` leaves out. */
        decisionsMore?: number;
        /** Open escalations held until their snooze expires or a new escalation occurs. */
        snoozed?: ({
          taskId: string;
          issueUrl: string;
          snoozedUntil: string;
        })[];
        /** Optional, uncapped source-qualified decision projection; preserves version-3 consumers. */
        humanGates?: HumanGateProjection;
        /** W1-T5373, optional; this instance's count read through the shared consumer, with its display page. */
        needsYou?: HumanGateCountSummary;
        /** Why a decision source was not read for this instance, by kind (`grill`, `task_question`): both live in core, so another instance names why. Its decisions are absent, never zero. */
        decisionsReasons?: {
          grill?: string;
          task_question?: string;
        };
      };
    };
    HumanGate: {
      kind: "escalation" | "manual_approval" | "task_question" | "feedback_grill" | "feedback_proposal" | "feedback_new" | "proposal" | "dependency_review" | "held_root" | "verify_human" | "pin_drift" | "stale_reviewer" | "blocked_pr" | "merge_held" | "operator_item";
      key: string;
      ownerSurface: "inbox" | "change-management";
      /** Original source timestamp, or null when absent; never a refresh timestamp. */
      openedAt: string | null;
      /** Source-owned evidence URL; absent evidence remains null. */
      url: string | null;
      reason: string;
      resolutionVerb: "approve" | "mark_handled" | "answer" | "ratify" | "reframe" | "triage" | "release_hold" | "release" | "retire" | "restart" | "rework" | "close" | "reratify" | "verify" | "acknowledge";
    };
    /** Exact only for complete coverage; otherwise an observed lower bound, never both. */
    HumanGateCount: ({
      count: number;
    }) | ({
      atLeast: number;
    });
    HumanGateProjection: {
      /** Deduplicated before display limits, oldest source time first. */
      gates: (HumanGate)[];
      count: {
        inbox: HumanGateCount;
        changeManagement: HumanGateCount;
        /** Observed Inbox kinds; the enclosing count supplies completeness. */
        byKind: {
          escalation?: number;
          manual_approval?: number;
          task_question?: number;
          feedback_grill?: number;
          feedback_proposal?: number;
          feedback_new?: number;
          proposal?: number;
          dependency_review?: number;
          held_root?: number;
          verify_human?: number;
          pin_drift?: number;
          stale_reviewer?: number;
          blocked_pr?: number;
          merge_held?: number;
          operator_item?: number;
        };
      };
      sources: ({
        name: string;
        instance: string | null;
        state: "complete" | "partial" | "unavailable";
        reason?: string;
      })[];
    };
    /** W1-T5373: one surface's needs-you number, from src/lib/human-gate.ts's `consumeHumanGateCounts`. Counted over every gate before any display cap; exact only under complete source coverage. */
    HumanGateCountSummary: {
      inbox: HumanGateCount;
      /** Observed Inbox kinds; the enclosing count supplies completeness. */
      byKind: {
        escalation?: number;
        manual_approval?: number;
        task_question?: number;
        feedback_grill?: number;
        feedback_proposal?: number;
        feedback_new?: number;
        proposal?: number;
        dependency_review?: number;
        held_root?: number;
        verify_human?: number;
        pin_drift?: number;
        stale_reviewer?: number;
        blocked_pr?: number;
        merge_held?: number;
        operator_item?: number;
      };
      /** Change-management gates, labelled separately and never added to `inbox`. */
      changeManagement: HumanGateCount;
      /** Present when the surface displays a page; `more` is what the page leaves out. */
      display?: {
        shown: number;
        more: HumanGateCount;
      };
      /** Kinds some readable source covers, and kinds no supplied source reads yet. */
      kinds: {
        covered: ("escalation" | "manual_approval" | "task_question" | "feedback_grill" | "feedback_proposal" | "feedback_new" | "proposal" | "dependency_review" | "held_root" | "verify_human" | "pin_drift" | "stale_reviewer" | "blocked_pr" | "merge_held" | "operator_item")[];
        missing: ("escalation" | "manual_approval" | "task_question" | "feedback_grill" | "feedback_proposal" | "feedback_new" | "proposal" | "dependency_review" | "held_root" | "verify_human" | "pin_drift" | "stale_reviewer" | "blocked_pr" | "merge_held" | "operator_item")[];
      };
      instances: ({
        instance: string;
        inbox: HumanGateCount;
      })[];
      /** Every source that did not attest complete coverage, with its reason. */
      uncertain: ({
        name: string;
        instance: string | null;
        state: "partial" | "unavailable";
        reason: string;
      })[];
    };
    /** One open thing the operator answers, with the ONE route that steers the answer. `answer.tier` is that route's write tier: a `high` one still needs the console's /v1/confirm nonce. `fields` are sent as given; the operator's own input goes in the route's text field (`text` for /v1/feedback, `answer` for /v1/questions/answer) or, for `choice`, the `disposition` picked from `options`. */
    NowDecision: {
      /** Stable: `grill:<feedbackId>`, `question:<task>:<ts>`, `manual:<task>:<issueUrl>` or `escalation:<task>:<issueUrl>`. */
      id: string;
      kind: "grill" | "task_question" | "manual_approval" | "escalation";
      instance: string;
      taskId?: string;
      title: string;
      /** Bounded to 2048 characters; the full text is in the task or feedback entry. */
      prompt: string;
      options?: (string)[];
      currentAssumption?: string;
      impactIfWrong?: "low" | "med";
      askedAt?: string;
      answer: {
        method: "POST";
        /** Core's own decisions name the unprefixed route. Another instance's escalation names that instance's mount, `/v1/i/<instance>/manual/approve` or `/v1/i/<instance>/escalation/mark-handled`, so the answer lands in its own state. */
        path: string;
        tier: "low" | "middle" | "high";
        fields: Record<string, string>;
        input: "text" | "choice" | "none";
      };
    };
    /** One board row as /now renders it; other StatusProjection fields stay on GET /v1/status. */
    NowTask: {
      taskId: string;
      title: string;
      status: string;
      /** Existing public risk, or the literal withheld for an ops task; never its private risk band. */
      risk: string;
      /** Present only for a task held in the ops catalog. */
      catalog?: "ops";
      /** The operator-approved public acceptance claims and proofs; other private task fields are withheld. */
      acceptance?: (AcceptanceCriterion)[];
      lastActivityAt?: string;
      prUrl?: string;
      prNumber?: number;
      phase?: string;
      /** The run's start; a consumer derives the running time from it (version 2 dropped `elapsedMs`). */
      startedAt?: string;
      needsHuman?: true;
      verifyHumanPending?: true;
      escalation?: {
        title?: string;
        issueUrl?: string;
        unverified?: true;
        openedAt?: string;
      };
      /** Stable current-dispatch identity; event timing and tool activity stay on recent entries. */
      worker?: {
        /** Proven by this instance task's current run start; absent when no dispatch identity is evidenced. */
        runId?: string;
        role?: "recon" | "implementer" | "reviewer" | "fixer" | "triage" | "retro" | "unknown";
        provider?: string;
        /** Only an explicit receipt from this run, never an assignment or requested model. */
        servedModel?: string;
        requestedModel?: string;
      };
      /** The run's worker liveness from its newest `worker.state` transition (BoardRow.workerState). The console's fleet map evidences a worker process only from this; absent means no transition was seen. */
      workerState?: "working" | "tool-executing" | "quiet";
      /** When the run went quiet; present only while `workerState` is `quiet`. */
      workerStateSince?: string;
      /** Running only on an open PR's strength, with no live lock and no recent activity. */
      processUnevidenced?: true;
    };
    /** The console's actionQueueFromStatus, precomputed. `strike` is parsed once from the sweep's reason in every form it writes, replacing the console's regex; `sortAt` is the time of the sweep row that began the PR's current disposition (a re-emitted one does not move it). */
    NowAction: {
      kind: "blocked_pr" | "merge_held";
      taskId?: string;
      prNumber?: number;
      prUrl?: string;
      disposition: string;
      reason: string;
      tone: "exhausted" | "held" | "blocked" | "unknown" | "repairing";
      strike?: {
        n: number;
        of: number;
      };
      sortAt?: string;
    };
    /** One RECENT feed row minted from a ledger line (src/lib/board.ts's `RecentActivityEntry`). */
    RecentActivityEntry: {
      taskId: string;
      runId?: string;
      title: string;
      /** `merged` is minted from a run's `verdict: merged` row or the sweep's `verdict.merged` credit, once per pull request. `started` is a `run.start` (detail: the run type), `review` a `review.posted` (detail: its state, verbatim), `automerge` an `automerge.armed`. A consumer must render an unknown verb, not drop it. */
      verb: "merged" | "verdict" | "fix" | "escalated" | "spend" | "run-refused" | "run-started" | "worker" | "started" | "review" | "automerge";
      /** The originating ledger line's own `ts`. */
      ts: string;
      detail?: string;
      costUsd?: number;
      numTurns?: number;
      prNumber?: number;
      prUrl?: string;
      eventKind?: "working" | "tool-executing" | "message";
      eventAt?: string;
      workerRole?: "recon" | "implementer" | "reviewer" | "fixer" | "triage" | "retro" | "unknown";
      provider?: string;
      requestedModel?: string;
      servedModel?: string;
      turnsSoFar?: number;
      toolName?: string;
      toolReason?: string;
      toolStartedAt?: string;
      toolCompletedAt?: string;
      toolDurationMs?: number;
      toolOutcome?: "success" | "error";
      /** GitHub decoration, present only when a read resolved it. */
      prTitle?: string;
      /** Present only when GitHub decoration was attempted and failed for this row. */
      githubUnavailable?: true;
    };
    /** GET /v1/recent's body -- at most `limit` (default 20) entries, newest first. */
    RecentActivityResult: {
      entries: (RecentActivityEntry)[];
      staleness?: ConsoleResponseStaleness;
    };
    /** One `measurement_cadence.ran` ledger row (src/lib/measurement-cadence.ts's `MeasurementCadenceRowEntry`). `result` is keyed by cadence verb (camelCased) and each value is that verb's SUMMARY (`summarizeMeasurementValue`): scalars, short strings and array counts. The verb set grows with the cadence, so the map is genuinely open, and so is each summary (`true`, not `{}`, so the strict view validator reads it open too: GET /v1/views/host). */
    SelfMeasurementRow: {
      ts: string;
      result: Record<string, never>;
    };
    /** The newest measurement rows, newest first. */
    SelfMeasurementRows: {
      status: "ok";
      rows: (SelfMeasurementRow)[];
    };
    /** The ledger union could not be read in full (no archive at all, or an unopenable rotation) -- never answered as an empty "never measured". */
    SelfMeasurementUnreadable: {
      status: "unreadable";
      reason: string;
    };
    /** `?detail=<verb>`: that verb's FULL report from the newest row carrying it. `value` is whatever that verb recorded, un-summarized, so its shape is the verb's own. */
    SelfMeasurementDetail: {
      verb: string;
      ts: string;
      value: unknown;
    };
    /** One plan acceptance criterion (src/lib/plan.ts's `AcceptanceCriterion`). */
    AcceptanceCriterion: {
      claim: string;
      proof: string;
      satisfied_by?: string;
      holdout?: boolean;
    };
    /** GET /v1/views/inbox-thread?id= (src/lib/inbox-thread-view.ts; P4-T10, mounted by W1-T13455): one Inbox thread, built on demand from the stored needsYou classification pages and the thread store. */
    InboxThreadView: {
      view: "inbox-thread";
      version: 1;
      generatedAt: string;
      asOf: string | null;
      stale: boolean;
      sources: (ViewSource)[];
      data: InboxThreadViewData;
    };
    /** The actual InboxThreadViewData from src/lib/inbox-thread-view.ts. */
    InboxThreadViewData: {
      threadId: string;
      found: boolean;
      /** Why found is false */
      reason?: string;
      thread?: InboxThreadDetail;
    };
    /** GET /v1/views/inbox-threads[?cursor=] (src/lib/inbox-threads-view.ts; W1-T13456): one page of the Inbox's thread list, the rows GET /v1/inbox/threads answers, built in the read-model view thread from the persisted classification, the plain-message store, the thread store and the read marks. */
    InboxThreadsView: {
      view: "inbox-threads";
      version: 1;
      generatedAt: string;
      asOf: string | null;
      stale: boolean;
      sources: (ViewSource)[];
      data: InboxThreadsViewData;
    };
    /** The actual InboxThreadsViewData from src/lib/inbox-threads-view.ts. No clock is in it. */
    InboxThreadsViewData: ({
      state: "ok";
      threads: (InboxThreadSummary)[];
      /** The classification snapshot the rows were projected from. */
      snapshotKey: string;
      /** The list's identity; every cursor binds it. */
      threadListKey: string;
      contract: "read-write" | "read-only";
      instance: string;
      repository?: string;
      completeness: "complete" | "partial";
      incompleteReason?: string;
      page: {
        index: number;
        of: number;
        total: number;
        /** The next page's cursor; absent on the last page. */
        nextCursor?: string;
      };
    }) | ({
      state: "unavailable";
      /** Why no list can be shown; never answered as an empty list. */
      reason: string;
    });
    /** GET /v1/views/task?instance=&id= (src/lib/task-view.ts; W1-T6370): a demand-materialized task page. Missing tasks return 200 with found=false; unavailable inputs carry their evidence in sources and, when the body is thin, data.reason. */
    TaskView: {
      view: "task";
      version: 1;
      generatedAt: string;
      asOf: string | null;
      stale: boolean;
      sources: (ViewSource)[];
      data: TaskViewData;
    };
    /** The actual TaskViewData from src/lib/task-view.ts, built from at most 400 newest fact rows. */
    TaskViewData: {
      instance: string;
      id: string;
      /** False when no projection row, plan record or fact names the task. */
      found: boolean;
      reason?: string;
      task?: {
        title: string;
        type: string;
        risk: string;
        priority?: number;
        status: string;
        dependsOn: (string)[];
        rationale?: string;
        acceptance: (AcceptanceCriterion)[];
      };
      projection?: {
        status: "queued" | "recon" | "prompted" | "running" | "review" | "fixing" | "diagnosing" | "blocked" | "merged" | "done";
        merged: boolean;
        source: "ledger" | "pr-field" | "manual-completion" | "trailer" | "head-branch" | "correction" | "none" | "throttled";
        prNumber?: number;
        prUrl?: string;
        prState?: string;
        phase?: "recon" | "implement" | "review" | "fix-rung";
        startedAt?: string;
        workerState?: "working" | "tool-executing" | "quiet";
      };
      /** Owned runs within the bounded fact window; only the newest ten get gateway PR details. */
      runs: (TaskViewRun)[];
      /** The newest fifty fact rows, newest first. */
      facts: ({
        seq: number;
        ts: string;
        step: string;
        runId?: string;
      })[];
      /** True when the fact read reaches its 400-row limit. */
      factsTruncated: boolean;
      tail?: {
        runId: string;
        lines: (string)[];
      };
      trace: {
        runs: number;
        merged: boolean;
        costUsd: number;
        lastVerdict?: string;
        firstTs?: string;
        lastTs?: string;
      };
      activity?: TaskActivity;
    };
    /** One bounded page of one run's activity (src/lib/task-view.ts; W1-T11395), present only when the request named activityRun. Read from the projector's activity_ring, matched on the row's own task_id and run_id and delivered in ring apply order. An empty available page with a cursor is caught up at that position; retentionGap and reset say the cursor could not be continued and the page restarts at the oldest retained event; unavailable says nothing about history. It is an observation feed only: it carries no prompt, credential, transcript body or tool argument, and it never starts, resumes, retries, reassigns or completes a worker. */
    TaskActivity: {
      state: "available" | "unavailable";
      runId: string;
      events: (TaskActivityEvent)[];
      /** More events of this run follow in the ring than this page carries. */
      hasMore: boolean;
      /** The ring rolled past the cursor, so events between it and the first one here may be lost. */
      retentionGap: boolean;
      /** The cursor does not belong to this ring (another corpus, a future position or a rebuilt store). */
      reset: boolean;
      /** Pass back as activityCursor. After the last event while hasMore, else the validated ring tail. */
      cursor?: string;
      ring?: {
        rows: number;
        capacity: number;
      };
      reason?: string;
    };
    TaskActivityEvent: {
      seq: number;
      /** The row's stable identity, its millisecond timestamp and line hash. */
      id: string;
      ts: string;
      step: string;
    };
    /** TaskCardRun extended with optional gateway PR evidence (src/lib/task-view.ts). */
    TaskViewRun: {
      runId: string;
      verdict?: string;
      costUsd?: number;
      prUrl?: string;
      pr?: TaskViewPr;
    };
    TaskViewPr: {
      url: string;
      number?: number;
      /** The gateway's state, or unknown with a reason when it cannot resolve the PR. */
      state: string;
      title?: string;
      reason?: string;
    };
    /** A dark view or a demand miss; a demand miss includes reason and retryMs. */
    TaskViewUnavailable: {
      error: "view_disabled" | "view_shadow" | "view_not_ready";
      view: "task";
      reason?: "timeout" | "saturated" | "no_worker";
      retryMs?: number;
    };
    /** One owned run in a task card's history -- read from the ledger, no GitHub call. */
    TaskCardRun: {
      runId: string;
      verdict?: string;
      costUsd?: number;
      prUrl?: string;
    };
    /** The row-click task card (src/lib/task-card.ts's `TaskCard`). */
    TaskCard: {
      id: string;
      title: string;
      rationale?: string;
      acceptance: (AcceptanceCriterion)[];
      dependsOn: (string)[];
      /** The GitHub-derived projection's status, falling back to the plan's own only when no projection resolved. */
      status: "queued" | "recon" | "prompted" | "running" | "review" | "fixing" | "diagnosing" | "blocked" | "merged" | "done";
      merged: boolean;
      prNumber?: number;
      prUrl?: string;
      runs: (TaskCardRun)[];
    };
    TaskCardResult: {
      card: TaskCard;
    };
    /** GET /v1/version's body -- the console sha captured at server start, and nothing else. */
    VersionResult: {
      sha: string;
    };
    /** One caller's reads of one route since the rollup began, and the newest read's time. */
    RouteReadTotals: {
      reads: number;
      lastAt: string | null;
    };
    /** One legacy cache layer's gate G reading. zeroConsoleDays counts whole days since the layer's newest console read, or since the rollup began. positiveControl is true when the views that replace it were read by the console inside that zero window; gateHolds needs both. */
    RouteReadLayerSummary: {
      layer: string;
      paths: (string)[];
      consoleReads: number;
      lastConsoleReadAt: string | null;
      zeroConsoleDays: number;
      positiveControl: boolean;
      gateHolds: boolean;
    };
    /** One served route's reads by caller. console and fleet are absent until that caller reads it. */
    RouteReadSummary: {
      path: string;
      kind: "view" | "legacy" | "other";
      layers: (string)[];
      zeroConsoleDays: number;
      console?: RouteReadTotals;
      fleet?: RouteReadTotals;
      latency?: RouteLatencyReading;
    };
    /** Handler milliseconds from the handler call to the response's finish, as a cumulative bucket histogram keyed by each bucket's upper bound (+Inf past the last). A percentile reads as its bucket's bound capped at maxMs, and is null with no reads. A window is the difference of two reads. */
    RouteLatencyReading: {
      n: number;
      maxMs: number;
      buckets: Record<string, number>;
      p50Ms: number | null;
      p99Ms: number | null;
    };
    /** View responses answered with a body (200 or 304), the stale ones, and per stale source the count by phase (none when the source named no phase); worstPhases names each source's worst. */
    RouteReadStaleness: {
      served: number;
      stale: number;
      byView: Record<string, {
        served: number;
        stale: number;
      }>;
      bySource: Record<string, {
        stale: number;
        phases: Record<string, number>;
      }>;
      worstPhases: Record<string, "warming" | "refreshing" | "catching_up" | "behind" | "elsewhere" | "failed" | "none">;
    };
    /** One push stream's live subscribers, its peak, and its opens, client closes and handovers by reason (slow_consumer is a dropped subscriber). */
    RouteReadStream: {
      opened: number;
      closed: number;
      peak: number;
      handovers: Record<string, number>;
      subscribers: number;
    };
    /** GET /v1/route-reads's body (src/lib/route-read-rollup.ts): the hourly serve.route_reads rollup folded into totals, plus the current hour's counts. */
    RouteReadsResult: {
      asOf: string;
      since: string | null;
      hours: number;
      gateDays: number;
      views: {
        consoleReads: number;
        lastConsoleReadAt: string | null;
      };
      layers: (RouteReadLayerSummary)[];
      routes: (RouteReadSummary)[];
      viewLatency: RouteLatencyReading;
      staleness: RouteReadStaleness;
      streams: {
        views: RouteReadStream;
        status: RouteReadStream;
      };
    };
    /** An existing inbox write route, attached at serve time when valid for the item's lane. */
    PlainOptionAction: {
      method: "POST";
      path: string;
      /** Fixed string fields to include in the request body. */
      fields: Record<string, string>;
      /** The free-text field the console must collect before posting. */
      input?: "reason" | "feedback" | "text";
    };
    /** One served inbox choice (src/lib/inbox-plain.ts's `ServedPlainOption`). */
    PlainOption: {
      label: string;
      consequence: string;
      /** Untagged stored options are served as reply suggestions without an action. */
      intent: "approve" | "decline" | "reframe" | "reply" | "keep";
      action?: PlainOptionAction;
    };
    /** W1-T4087: an inbox item's plain-language message (src/lib/inbox-plain.ts's `PlainInboxMessage`) -- the model writer's text when it passed the plain-message check, otherwise the item kind's template. The raw proposal summary is never promoted to it. */
    PlainInboxMessage: {
      /** 15 words or fewer. */
      headline: string;
      whatHappened: string;
      /** What the daemon needs from the operator, as an instruction. */
      whatWeNeed: string;
      /** What happens if nobody acts. */
      ifNothingHappens: string;
      /** Two or three options. */
      options: (PlainOption)[];
      /** Who wrote it -- the model writer or the per-kind template. */
      source: "writer" | "template";
      /** Optional cache provenance, not verification of the writer's factual claims. */
      sourceFingerprint?: string;
    };
    /** One task a READY proposal's drafted fragment would file (src/lib/panel-graph.ts's `InboxDraftedTask`). */
    InboxDraftedTask: {
      id: string;
      title: string;
    };
    /** One failing readiness predicate `classifyProposal` named for a not-ready proposal (src/lib/inbox.ts's `PredicateFailure`) -- never a bare "not ready". */
    InboxPredicateFailure: {
      predicate: "drafted" | "deps_merged" | "deps_observable" | "evidence_anchors" | "lint_clean" | "no_conflict";
      detail: string;
    };
    /** W1-T8950: the decision the fleet recommends on an operator inbox item (src/lib/inbox-recommendation.ts's `ServedRecommendation`). Served only while current for the item's summary, lane and task record; fleet items never carry it. `route` is attached at serve time with the option mapping (approve only on a ready item; keep carries none). */
    InboxRecommendation: {
      action: "approve" | "decline" | "reframe" | "reply" | "keep";
      /** The exact reason, feedback or reply text the action posts as its input. */
      text?: string;
      /** One plain sentence. */
      why: string;
      /** Merged PR numbers ("#11199"), shas on main, task ids, or file paths. */
      evidence: (string)[];
      /** True only with evidence of a merged change on main that resolves the subject. */
      obsolete: boolean;
      /** The shared root cause, when several items are one cause. */
      group?: string;
      /** When the recommendation was written (ISO 8601). */
      generatedAt: string;
      source: "writer" | "operator-session-seed";
      route?: PlainOptionAction;
    };
    /** One READY-to-ratify proposal (src/lib/panel-graph.ts's `InboxReadyItem`); the drafted tasks ride along so the operator sees exactly what APPROVE would file. */
    InboxReadyItem: {
      snapshotAttention?: InboxSnapshotAttention;
      /** Why the previous keep decision lapsed after a material state change. */
      keptChanged?: string;
      approval?: InboxApprovalProgress;
      from?: InboxSender;
      /** When the item arrived (RFC 3339 UTC), from a recorded instant (a ruling's judged_at, else the first time the inbox classified it); null only when neither exists. */
      receivedAt?: string | null;
      /** The latest stored instant among receivedAt, the item's reframe/decline/restore rows and its thread's newest message (RFC 3339 UTC, never earlier than receivedAt). */
      lastActivityAt?: string | null;
      /** The key a console groups a sender's items into one thread by (equal to from.kind). */
      groupKey?: string;
      /** Present on needsYou lane items only. */
      classification?: "ASK" | "RECORD";
      proposalId: string;
      /** The raw proposal summary (the console's Details). */
      summary: string;
      plain: PlainInboxMessage;
      recommendation?: InboxRecommendation;
      /** The drafted fragment's stamp line, when the draft carries one. */
      stampLine?: string;
      draftedTasks: (InboxDraftedTask)[];
    };
    /** One proposal an Architect worker is drafting right now (src/lib/panel-graph.ts's `InboxDraftingItem`). */
    InboxDraftingItem: {
      snapshotAttention?: InboxSnapshotAttention;
      /** Why the previous keep decision lapsed after a material state change. */
      keptChanged?: string;
      approval?: InboxApprovalProgress;
      from?: InboxSender;
      /** When the item arrived (RFC 3339 UTC), from a recorded instant (a ruling's judged_at, else the first time the inbox classified it); null only when neither exists. */
      receivedAt?: string | null;
      /** The latest stored instant among receivedAt, the item's reframe/decline/restore rows and its thread's newest message (RFC 3339 UTC, never earlier than receivedAt). */
      lastActivityAt?: string | null;
      /** The key a console groups a sender's items into one thread by (equal to from.kind). */
      groupKey?: string;
      /** Present on needsYou lane items only. */
      classification?: "ASK" | "RECORD";
      proposalId: string;
      summary: string;
      plain: PlainInboxMessage;
      recommendation?: InboxRecommendation;
      /** When the drafting worker was spawned; an empty string when unrecorded. */
      spawnedAt: string;
    };
    /** W1-T2604: one not-ready proposal with the exact predicate failures that hold it (src/lib/panel-graph.ts's `InboxNotReadyItem`). W1-T5340 adds its classified `state`, a deferred item's `trigger`, and the reframe `resolution`. */
    InboxNotReadyItem: {
      snapshotAttention?: InboxSnapshotAttention;
      /** Why the previous keep decision lapsed after a material state change. */
      keptChanged?: string;
      approval?: InboxApprovalProgress;
      retirement?: InboxRetirement;
      needsTriageReason?: string;
      from?: InboxSender;
      /** When the item arrived (RFC 3339 UTC), from a recorded instant (a ruling's judged_at, else the first time the inbox classified it); null only when neither exists. */
      receivedAt?: string | null;
      /** The latest stored instant among receivedAt, the item's reframe/decline/restore rows and its thread's newest message (RFC 3339 UTC, never earlier than receivedAt). */
      lastActivityAt?: string | null;
      /** The key a console groups a sender's items into one thread by (equal to from.kind). */
      groupKey?: string;
      /** Present on needsYou lane items only. */
      classification?: "ASK" | "RECORD";
      proposalId: string;
      summary: string;
      plain: PlainInboxMessage;
      recommendation?: InboxRecommendation;
      reasons: (InboxPredicateFailure)[];
      state?: "not_ready" | "deferred_with_trigger";
      /** The unfired trigger holding a `deferred_with_trigger` proposal (src/lib/inbox.ts's `ProposalTrigger`). */
      trigger?: {
        description: string;
        fired: boolean;
      };
      /** How the operator resolves a not-ready or deferred proposal (W1-T5340). */
      resolution?: {
        method: "POST";
        path: "/v1/inbox/reframe";
        fields: {
          proposalId: string;
        };
      };
    };
    /** W1-T3408: one DECLINED proposal (src/lib/panel-graph.ts's `InboxDeclinedItem`), so POST /v1/inbox/restore's argument is discoverable. Nothing here is actionable except restore. */
    InboxDeclinedItem: {
      snapshotAttention?: InboxSnapshotAttention;
      /** Why the previous keep decision lapsed after a material state change. */
      keptChanged?: string;
      from?: InboxSender;
      /** When the item arrived (RFC 3339 UTC), from a recorded instant (a ruling's judged_at, else the first time the inbox classified it); null only when neither exists. */
      receivedAt?: string | null;
      /** The latest stored instant among receivedAt, the item's reframe/decline/restore rows and its thread's newest message (RFC 3339 UTC, never earlier than receivedAt). */
      lastActivityAt?: string | null;
      /** The key a console groups a sender's items into one thread by (equal to from.kind). */
      groupKey?: string;
      /** Present on needsYou lane items only. */
      classification?: "ASK" | "RECORD";
      proposalId: string;
      summary: string;
      plain: PlainInboxMessage;
      recommendation?: InboxRecommendation;
      /** The latest `panel.proposal_declined` row's reason, verbatim. */
      reason: string;
    };
    /** W1-T4086: the operator-owned subset of each lane (`inboxOwner(...) === "operator"`), built by GET /v1/inbox's handler from the same four arrays. */
    InboxNeedsYou: {
      ready: (InboxReadyItem)[];
      drafting: (InboxDraftingItem)[];
      notReady: (InboxNotReadyItem)[];
      declined: (InboxDeclinedItem)[];
    };
    /** W1-T4086/W1-T4089: one fleet-owned proposal with the lane it sits in and the fleet lane's latest decision, when it has made one (src/lib/panel-graph.ts's `InboxFleetItem`). */
    InboxFleetItem: {
      snapshotAttention?: InboxSnapshotAttention;
      from?: InboxSender;
      /** When the item arrived (RFC 3339 UTC), from a recorded instant (a ruling's judged_at, else the first time the inbox classified it); null only when neither exists. */
      receivedAt?: string | null;
      /** The latest stored instant among receivedAt, the item's reframe/decline/restore rows and its thread's newest message (RFC 3339 UTC, never earlier than receivedAt). */
      lastActivityAt?: string | null;
      /** The key a console groups a sender's items into one thread by (equal to from.kind). */
      groupKey?: string;
      proposalId: string;
      summary: string;
      plain: PlainInboxMessage;
      lane: "ready" | "drafting" | "notReady" | "declined";
      /** The fleet lane's latest decision (src/lib/fleet-lane.ts's `FleetLaneDecision`). */
      decision?: "file" | "merge";
      /** That decision's plain reason; present exactly when `decision` is. */
      reason?: string;
    };
    /** GET /v1/inbox's body (src/lib/panel-graph.ts's `buildInboxRoute`). Deferred, ratified and retired proposals are never returned. The four top-level lanes hold every owner's items; `needsYou` and `fleet` split them by who must act. `declined`, `needsYou` and `fleet` are optional ONLY because the console cache's cold fallback body (serve.ts's `fallbackBodyForCachedRead`) carries just `ready`, `drafting` and `notReady`; every handler-computed body carries all six. */
    InboxResult: {
      /** Completed maintained classification shared by sections, pages and the attention census; absent from older unqualified bodies. */
      snapshotKey?: string;
      planSource?: PlanSource;
      ready: (InboxReadyItem)[];
      drafting: (InboxDraftingItem)[];
      notReady: (InboxNotReadyItem)[];
      declined?: (InboxDeclinedItem)[];
      needsYou?: InboxNeedsYou;
      fleet?: (InboxFleetItem)[];
      /** W1-T8831 -- items the operator archived (POST /v1/inbox/archive); each carries `archivedAt`. */
      archived?: (InboxViewItem)[];
      /** W1-T8831 -- items snoozed until later (POST /v1/inbox/snooze); each carries `snoozedUntil`. */
      snoozed?: (InboxViewItem)[];
      /** Items held by a keep decision; each carries keptAt and its original lane. */
      kept?: (InboxViewItem)[];
      counts?: InboxCounts;
      staleness?: ConsoleResponseStaleness;
      /** W1-T5897 -- under serve's slow lane, the `generatedAt` of the persisted classification this body was built from. */
      classifiedAt?: string;
    };
    /** One stored daily digest (src/lib/serve.ts's `ConsoleInboxDigestEntry`). */
    InboxDigestEntry: {
      ts: string;
      text: string;
    };
    /** GET /v1/inbox/digests's body (src/lib/serve.ts's `ConsoleInboxDigests`) -- the newest digests, up to the render window (`CONSOLE_INBOX_DIGEST_LIMIT`, 10), oldest first. */
    InboxDigestsResult: {
      entries: (InboxDigestEntry)[];
      /** Valid entries older than the render window that were left out. */
      omitted: number;
      /** Present only when the digest store could not be read or parsed; `entries` is then empty. A missing store is not an error and carries no reason. */
      reason?: string;
    };
    /** An action an inbox thread offers or records (src/lib/inbox-thread.ts's `InboxThreadAction`). */
    InboxThreadAction: "approve" | "decline" | "edit" | "restore";
    /** What the daemon's responder did on a thread, and how to undo it. */
    InboxThreadActionTaken: {
      action: InboxThreadAction;
      undo?: string;
    };
    /** A new source-captured input, scoped by the verified repository binding. A digest validates content, not identity or permission. Legacy records are not backfilled. */
    InboxInputReference: {
      id: string;
      repository: string;
      proposalId: string;
      threadId: string;
      contentSha256: string;
    };
    /** An explicit same-scope response to captured inputs. Queued verifies a handoff, not completed work. Unknown is not success and never authorizes replay. */
    InboxResponseReference: {
      id: string;
      repository: string;
      proposalId: string;
      threadId: string;
      inputs: (InboxInputReference)[];
      outcome: "queued" | "completed" | "unknown";
    };
    /** A stored thread message's structured extras (src/lib/inbox-thread.ts's `ThreadMessageExtra`). */
    InboxThreadMessageExtra: {
      input?: InboxInputReference;
      response?: InboxResponseReference;
      event?: {
        key: string;
        kind: "reframed" | "declined" | "restored" | "approved" | "released" | "redrafted" | "task_filed" | "released_to_fleet" | "refused" | "retired" | "retirement_outcome";
      };
      did?: InboxThreadActionTaken;
      suggestedAction?: InboxThreadAction;
      /** The message is one of the responder's bounded clarifying questions. */
      question?: boolean;
      /** The operator display name a reply was sent under (audit only). */
      operator?: string;
      /** The idempotency id POST /v1/inbox/thread/reply stored the reply under. */
      replyId?: string;
    };
    /** One message on an inbox thread (src/lib/inbox-responder.ts's `ThreadMessageView`). Message `seq` 0 is the opening message, derived on read from the item's plain message and never stored; it alone carries `plain` and `actions`. */
    InboxThreadMessage: {
      seq: number;
      from: "daemon" | "operator";
      text: string;
      /** Epoch milliseconds; null on the derived opening message. */
      ts: number | null;
      plain?: PlainInboxMessage;
      /** On the opening message -- the actions the item's current state allows. */
      actions?: (InboxThreadAction)[];
      extra?: InboxThreadMessageExtra;
    };
    /** Exact captured-input correspondence within this source reading, not write authority or proof of task/PR completion. Scope comes from the registered source, never stored input labels or the selected account. Unknown or missing legacy correspondence is not zero. Explicitly verified retraction removes pending work without deleting the input history. */
    InboxThreadCorrespondence: {
      state: "linked" | "unknown";
      /** Repository established by the source binding, if available. */
      repository?: string;
      /** Unacknowledged active captured inputs; null when correspondence is unknown. */
      pendingInputs: number | null;
      /** Active inputs queued but not completed; null when correspondence is unknown. */
      pendingWork: number | null;
    };
    /** One operator thread in GET /v1/inbox/threads (src/lib/inbox-responder.ts's `ThreadSummaryView`). A declined item is listed only once someone has written on its thread. */
    InboxThreadSummary: {
      /** `thread:<proposalId>::inbox::-::-` (src/lib/inbox-thread.ts's `inboxThreadId`). */
      threadId: string;
      proposalId: string;
      /** The item's plain headline. */
      headline: string;
      /** The latest message's first sentence, at most 160 characters. */
      snippet: string;
      /** Conversation direction, including exact pending input/work when linked; use attention for an actionable count. */
      waitingOn: "operator" | "daemon";
      /** Current operator attention from proposal state and an explicit thread question. */
      attention: "decision" | "reply" | "in_progress" | "history" | "awaiting_daemon";
      /** The latest message's epoch milliseconds; null when only the derived opening message exists. */
      lastActivity: number | null;
      /** Messages including the derived opening message. */
      messageCount: number;
      /** The daemon wrote last and the read mark is behind that message. */
      unread: boolean;
      correspondence?: InboxThreadCorrespondence;
    };
    /** Classification evidence, not the HTTP read time or permission to write. Partial coverage never establishes a complete empty Inbox. */
    InboxThreadListSource: {
      state: "fresh" | "stale";
      completeness: "complete" | "partial";
      classifiedAt: string;
      /** Null when the classification was not confirmed current. */
      verifiedAt: string | null;
      ageMs: number;
      builtAt: string;
      refreshError?: string;
    };
    /** Continuation over one exact threadListKey; terminal coverage requires unique rows totaling total. A prefix is not a verified complete list. */
    InboxThreadListPage: {
      total: number;
      /** Opaque generation/scope/representation-bound continuation; absent only at the end. */
      nextCursor?: string;
    };
    /** GET /v1/inbox/threads's body -- waiting-on-you first, then most recent activity. */
    InboxThreadsResult: {
      planSource?: PlanSource;
      source?: InboxThreadListSource;
      /** Present with opt-in pages. Binds semantic classification/items, stored messages, marks, public scope and representation, not verification clocks. Not the proposal classification snapshot key. */
      threadListKey?: string;
      page?: InboxThreadListPage;
      threads: (InboxThreadSummary)[];
    };
    InstanceInboxThreadsResult: (InboxThreadsResult) & ({
      repository: string;
      instance: string;
      contract: "read-write" | "read-only";
    });
    InboxAttentionCensusSourceState: "observed" | "partial" | "unavailable";
    InboxAttentionCensusFact: {
      source: string;
      detail: string;
    };
    InboxAttentionCensusItem: {
      retirement?: InboxRetirement;
      needsTriageReason?: string;
      threadId: string;
      proposalId: string;
      taskId?: string;
      kind: string;
      /** Last-speaker direction, not proof of actionability. */
      waitingOn: "operator" | "daemon";
      attention: "decision" | "reply" | "in_progress" | "history" | "awaiting_daemon";
      /** Current source classification or unavailable. */
      classification: string;
      whyMe: string;
      sourceFacts: (InboxAttentionCensusFact)[];
      retiredReason?: string;
      judgment?: InboxAttentionJudgment;
    };
    /** Current task-verification evidence; unclassified is never an operator ruling. */
    InboxAttentionJudgment: {
      state: "judged" | "unclassified";
      reason: string;
      decision?: "needs_operator" | "automate" | "backlog";
      at?: string | null;
      /** Exact advisory correction receipts supplied to this judgment; no execution authority. */
      whyMeReceiptIds?: (string)[];
    };
    /** Read-only retirement outcome audit. Missing scope, continuity, controls or outcomes remains unmeasurable; no proposal is changed. */
    InboxDismissalAudit: {
      contract: "inbox-dismissal-audit-v1";
      state: "measured" | "unmeasurable";
      scope: {
        instance: string | null;
        repository: string | null;
      };
      window: {
        from: string;
        to: string;
      };
      coverage: {
        receipts: "observed" | "partial" | "unavailable";
        outcomes: "observed" | "partial" | "unavailable";
        plan: "observed" | "partial" | "unavailable";
        registry: "observed" | "partial" | "unavailable";
      };
      controls: {
        heldSecurity: {
          observed: boolean;
          passed: boolean;
          taskId: "W1-T216";
        };
        terminalMechanical: {
          observed: boolean;
          passed: boolean;
        };
      };
      /** Eligible receipts and audited receipts use the same units. Only returned evidence rows are capped. */
      denominator: {
        eligible: number;
        sampled: number;
        returned: number;
        unqualified: number;
        foreign: number;
        duplicates: number;
        conflicting: number;
      };
      /** Observed lower bounds, never a certified zero without coverage. */
      observed: {
        falseDismissals: number;
        terminalConfirmed: number;
        restored: number;
        unresolved: number;
      };
      measurement: {
        falseDismissals: number | null;
        falseDismissalRate: number | null;
      };
      items: ({
        receiptId: string;
        proposalId: string;
        taskId: string | null;
        snapshotKey: string;
        retiredAt: string;
        outcome: "false_dismissal" | "terminal_confirmed" | "unresolved";
        restored: boolean;
        evidence: (string)[];
      })[];
      truncated: boolean;
    };
    /** Read-only core-daemon census. Snapshot counts may overcount actionability when a release source is missing; verifiedCounts are conservative lower bounds. No proposal is changed. */
    InboxAttentionCensusResult: {
      /** At most 16 KiB of serialized retirement views; completeness is retirementHistory. */
      retirements?: (InboxRetirement)[];
      retirementHistory?: InboxRetirementHistory;
      whyMeFeedback?: InboxWhyMeFeedback;
      dismissalAudit?: InboxDismissalAudit;
      planSource?: PlanSource;
      scope: "core";
      state: "complete" | "partial";
      countSemantics: "observed_snapshot_not_verified";
      /** Deterministic SHA-256 of the source-qualified response before this field. */
      snapshotKey: string;
      /** When the census that a slow lane keeps was made and read; absent when the census was made for this request. */
      source?: {
        state: "fresh";
        classifiedAt: string;
        builtAt: string;
        verifiedAt: string;
        ageMs: number;
      };
      sources: {
        plan: InboxAttentionCensusSourceState;
        registry: InboxAttentionCensusSourceState;
        liveLedger: InboxAttentionCensusSourceState;
        /** Partial even when all retained rotations are readable: the available corpus does not prove there were no earlier release receipts before its oldest file. */
        archiveLedger: InboxAttentionCensusSourceState;
        githubProjection: InboxAttentionCensusSourceState;
      };
      /** Observed current thread population, not a verified actionable count when partial. */
      counts: {
        decision: number;
        reply: number;
        in_progress: number;
        history: number;
        awaiting_daemon: number;
      };
      /** Classification of observed decision-labelled items. These categories sum to counts.decision; ready does not imply that operator judgment is required, and needsPreparation is not a dismissal instruction. All values are observational under partial source coverage. */
      decisionReadiness: {
        ready: number;
        needsPreparation: number;
        /** Human-verification asks with unclassified judgement evidence. */
        needsTriage: number;
        unknown: number;
      };
      /** Conservative lower bounds; zero when any needed source is partial. */
      verifiedCounts: {
        decision: number;
        reply: number;
        in_progress: number;
        history: number;
        awaiting_daemon: number;
      };
      kinds: Record<string, number>;
      items: (InboxAttentionCensusItem)[];
      discrepancy?: "active_human_ask_has_release_receipt";
    };
    /** GET /v1/inbox/thread's body (src/lib/inbox-responder.ts's `ThreadDetailView`, which extends `ThreadSummaryView`; flattened here because this generator's subset has no allOf). */
    InboxThreadDetail: {
      threadId: string;
      proposalId: string;
      headline: string;
      snippet: string;
      waitingOn: "operator" | "daemon";
      attention: "decision" | "reply" | "in_progress" | "history" | "awaiting_daemon";
      lastActivity: number | null;
      messageCount: number;
      unread: boolean;
      correspondence?: InboxThreadCorrespondence;
      /** The raw proposal summary, for the console's Details. */
      details: string;
      /** Oldest first; `seq` 0 is the derived opening message. */
      messages: (InboxThreadMessage)[];
    };
    /** POST /v1/inbox/thread/reply's body (src/lib/panel-graph.ts's `validateThreadReply`). */
    InboxThreadReplyRequest: {
      /** An inbox thread id, `thread:<proposalId>::inbox::-::-`. */
      threadId: string;
      /** Must be non-blank; stored trimmed. */
      text: string;
      /** Client idempotency key. The same caller token, thread and intentId always derive the same `replyId`, so a retry is answered `duplicate: true` rather than appended twice. */
      intentId?: string;
    };
    /** POST /v1/inbox/thread/reply's 200 body. `delivery: delivered` means the reply is in the thread store; `audit` says separately whether its `inbox.thread_replied` ledger row was written (`recorded`), could not be written (`gap`), or could not be confirmed either way for a duplicate (`unverified`). */
    InboxThreadReplyResult: {
      ok: boolean;
      delivery: "delivered";
      audit: "recorded" | "gap" | "unverified";
      replyId: string;
      threadId: string;
      waitingOn: "daemon";
      /** True when this replyId was already stored with the same text. */
      duplicate: boolean;
    };
    /** A non-2xx body from POST /v1/inbox/thread/reply's handler. `delivery` says whether the reply is known not to be stored (`not_delivered`) or cannot be confirmed (`unverified`). */
    InboxThreadReplyRefusal: {
      error: "not_found" | "reply_store_unavailable" | "reply_intent_conflict" | "reply_in_progress" | "inbox_not_ready";
      detail?: string;
      delivery?: "not_delivered" | "unverified";
      replyId?: string;
      /** On `reply_intent_conflict` -- the stored reply's id, whose text differs from this one. */
      priorReplyId?: string;
    };
    /** POST /v1/inbox/thread/read's body (src/lib/panel-graph.ts's `validateThreadRead`). */
    InboxThreadReadRequest: {
      threadId: string;
      /** Mark read up to and including this message; must not exceed the thread's last `seq`. */
      seq: number;
    };
    /** A bare acknowledgement: `{ ok: true }`. */
    InboxOkResult: {
      ok: boolean;
    };
    /** POST /v1/inbox/approve's body (src/lib/panel-graph.ts's `validateApproveProposal`). */
    InboxProposalRequest: {
      /** A proposal id from the active registry; must be non-blank. */
      proposalId: string;
    };
    InstanceInboxThreadDetail: (InboxThreadDetail) & ({
      repository: string;
      instance: string;
      contract: "read-write" | "read-only";
    });
    InstanceInboxThreadReplyRequest: (InboxThreadReplyRequest) & ({
      repository: string;
      instance: string;
      /** Names this one write; a repeat never writes twice. */
      intentId: string;
    });
    InstanceInboxThreadReplyResult: (InboxThreadReplyResult) & ({
      repository: string;
      instance: string;
      receipt: InstanceInboxReceipt;
      replayed: boolean;
    });
    InstanceInboxThreadReadRequest: (InboxThreadReadRequest) & ({
      repository: string;
      instance: string;
      /** Names this one write; a repeat never writes twice. */
      intentId: string;
    });
    InstanceInboxThreadReadResult: (InboxOkResult) & ({
      repository: string;
      instance: string;
      receipt: InstanceInboxReceipt;
      replayed: boolean;
    });
    /** The durable record of one inbox write of an instance (src/lib/instance-inbox-contract.ts's `receiptView`). */
    InstanceInboxReceipt: {
      intentId: string;
      key: string;
      status: "pending" | "settled" | "unknown";
      action: string;
      threadId: string;
    };
    InstanceInboxProposal: {
      repository: string;
      instance: string;
      contract: "read-write" | "read-only";
      proposalId: string;
      summary: string;
      /** Identity of this active proposal. Reframe must echo it; a changed proposal is refused. */
      snapshotKey: string;
      actions: ({
        action: "reframe";
        tier: "low";
        path: string;
      })[];
    };
    InboxRetirementScope: {
      repository: string;
      instance: string;
      proposalId: string;
      taskId: string | null;
    };
    InboxRetirement: {
      retirementId: string;
      /** Immutable original retirement snapshot anchor. */
      snapshotKey: string;
      scope: InboxRetirementScope;
      proofId: string;
      proofKind: "merged-task" | "plan-retirement" | "handoff" | "successor";
      reason: string;
      state: "retired" | "restored_for_review";
    };
    /** Byte-bounded maintained classification projection, separate from the full audit denominator. */
    InboxRetirementHistory: {
      state: "observed" | "absent" | "unavailable";
      /** Null when absent or unavailable; observed empty is zero. */
      total: number | null;
      returned: number;
      truncated: boolean;
      countSemantics: "maintained_classification_retirements";
    };
    InboxRetirementRestoreRequest: {
      repository: string;
      instance: string;
      proposalId: string;
      /** Exactly thread:<proposalId>::inbox::-::-. */
      threadId: string;
      intentId: string;
      retirementId: string;
      snapshotKey: string;
      taskId: string | null;
      /** Nonblank */
      reason: string;
    };
    InboxRetirementRestoreReceipt: {
      id: string;
      kind: "restore";
      scope: InboxRetirementScope;
      snapshotKey: string;
      retirementId: string;
      at: string;
      authority: "operator";
      operator: string;
      intentId: string;
    };
    InboxRetirementRestoreResult: {
      repository: string;
      instance: string;
      ok: true;
      accepted: true;
      delivery: "delivered";
      audit: "journal_recorded";
      materialization: "pending_refresh";
      replayed?: true;
      receipt: InboxRetirementRestoreReceipt;
    };
    InboxWhyMeCorrectionRequest: {
      repository: string;
      instance: string;
      threadId: string;
      proposalId: string;
      snapshotKey: string;
      intentId: string;
      correction: "fleet_can_handle" | "still_need_me";
      note?: string;
      supersedes?: string;
    };
    InboxWhyMeCorrection: {
      repository: string;
      instance: string;
      threadId: string;
      proposalId: string;
      snapshotKey: string;
      intentId: string;
      correction: "fleet_can_handle" | "still_need_me";
      note: string;
      supersedes?: string;
      receiptId: string;
      /** Service-verified actor; never a client-supplied identity. */
      operator: string;
      recordedAt: string;
      original: {
        whyMe: string;
        sourceFacts: (InboxAttentionCensusFact)[];
        judgment?: InboxAttentionJudgment;
      };
    };
    /** Fleet observation of advisory feedback against its maintained assessment; never execution or release authority. */
    InboxWhyMeOutcome: {
      observedAt: string;
      /** As-of time of the maintained assessment */
      assessmentAt: string;
      snapshotKey: string;
      state: "held" | "awaiting_assessment" | "assessment_observed" | "item_absent" | "superseded" | "snapshot_changed";
      authority: "unchanged";
      classification?: string;
      /** Receipt-joined means the existing judge received this advisory input; it does not claim a causal benefit. */
      assessmentRelation: "receipt_joined" | "unjoined";
      judgment?: InboxAttentionJudgment;
    };
    /** Separate maintained advisory receipt projection. Its identity/generatedAt qualify its own history; classificationSnapshotKey names the unchanged frozen census. It never changes census items, authority or page keys. Missing outcomes are pending; partial history is not verified absence. Public items are bounded to 16KiB; every original settled receipt remains durable. */
    InboxWhyMeFeedback: {
      contract: "inbox-why-me-v1";
      identity: string;
      generatedAt: string;
      scope: {
        repository: string;
        instance: string;
      };
      classificationSnapshotKey: string;
      state: "observed" | "partial" | "unavailable";
      reason?: string;
      total: number;
      truncated: boolean;
      items: ((InboxWhyMeCorrection) & ({
        mismatch: boolean;
        active: boolean;
        /** Latest non-superseded correction for this operator/ask; historical snapshot context remains explicit. */
        latest: boolean;
        /** Current non-judge source facts still match the original ask. */
        sameAskFacts: boolean;
        currentSnapshot: boolean;
        outcome?: InboxWhyMeOutcome;
      }))[];
    };
    InboxWhyMeCorrectionResult: {
      repository: string;
      instance: string;
      ok: true;
      delivery: "delivered";
      authority: "feedback_only";
      audit: "receipt_recorded";
      correction: InboxWhyMeCorrection;
      replayed?: boolean;
      receipt: {
        intentId: string;
        key: string;
        status: "settled";
        action: "why-me-correction";
        threadId: string;
      };
    };
    InstanceInboxReframeRequest: (InboxReframeRequest) & ({
      repository: string;
      instance: string;
      /** Must identify the same proposal as proposalId. */
      threadId: string;
      intentId: string;
      snapshotKey: string;
    });
    InstanceInboxReframeResult: {
      repository: string;
      instance: string;
      proposalId: string;
      ok: true;
      delivery: "delivered";
      draftInvalidated: true;
      replayed?: boolean;
      receipt: {
        intentId: string;
        key: string;
        status: "settled" | "unknown";
        action: "reframe";
        threadId: string;
      };
    };
    /** POST /v1/inbox/reframe's body (src/lib/panel-graph.ts's `validateReframeProposal`). */
    InboxReframeRequest: {
      proposalId: string;
      /** The operator's feedback, captured verbatim; must be non-blank. */
      feedback: string;
    };
    /** Record the observed state as a keep decision, or clear it with kept false. */
    InboxKeepRequest: {
      proposalId: string;
      /** Optional operator reason recorded verbatim. */
      reason?: string;
      /** False clears the decision immediately. */
      kept?: boolean;
    };
    InboxKeepResult: {
      ok: true;
      proposalId: string;
      kept: boolean;
      /** Present while kept; repeating an unchanged decision preserves its instant. */
      keptAt?: string;
    };
    /** POST /v1/inbox/archive's body (src/lib/panel-graph.ts's `validateArchiveProposal`). */
    InboxArchiveRequest: {
      proposalId: string;
      /** true sets the item aside; false brings it back. */
      archived: boolean;
    };
    /** POST /v1/inbox/archive's 200 body. */
    InboxArchiveResult: {
      ok: boolean;
      proposalId: string;
      archived: boolean;
      /** Present while archived; the first archive's instant */
      archivedAt?: string;
    };
    /** POST /v1/inbox/snooze's body (src/lib/panel-graph.ts's `validateSnoozeProposal`). */
    InboxSnoozeRequest: {
      proposalId: string;
      /** RFC 3339 UTC time in the future when the item returns; null wakes it now. */
      until: string | null;
    };
    /** POST /v1/inbox/snooze's 200 body. */
    InboxSnoozeResult: {
      ok: boolean;
      proposalId: string;
      snoozedUntil: string | null;
    };
    /** POST /v1/inbox/decline's and POST /v1/inbox/restore's body (src/lib/panel-graph.ts's `validateDeclineProposal`, shared by both). `reason` is required on restore too. */
    InboxVerdictRequest: {
      proposalId: string;
      /** Recorded verbatim on the `panel.proposal_declined` / `panel.proposal_restored` row; must be non-blank. */
      reason: string;
    };
    /** POST /v1/inbox/approve's and POST /v1/inbox/reframe's 200 body. `started` confirms only the hand-off to a detached `rmd approve` / `rmd reframe`; the resulting PR surfaces through the console's own polling. */
    InboxProposalStartedResult: {
      ok: boolean;
      proposalId: string;
      started: boolean;
    };
    /** POST /v1/inbox/decline's 200 body. */
    InboxDeclineResult: {
      ok: boolean;
      proposalId: string;
      declined: boolean;
    };
    /** POST /v1/inbox/restore's 200 body. */
    InboxRestoreResult: {
      ok: boolean;
      proposalId: string;
      restored: boolean;
    };
    InboxSnapshotRefusal: {
      error: "invalid_cursor" | "inbox_snapshot_changed" | "inbox_snapshot_pending" | "inbox_snapshot_stale" | "plan_source_unavailable";
      detail: string;
      restartRequired?: true;
      snapshotKey?: string;
    };
    /** A handler-level refusal from an inbox route, always with a human-readable `detail`. `not_found` (no active proposal / no current operator thread), `not_ready` (approve of a proposal not currently READY -- detail is `refusalReason`), `already_ratified`, `already_declined`, `not_declined` (src/lib/inbox.ts's `applyProposalVerdict`), `seq_ahead` (a read mark past the last message), `thread_store_unreadable`, `inbox_not_ready` (W1-T5897: serve's slow lane has not persisted an inbox classification yet), `plan_source_unavailable` (W1-T5639: serve has not read the plan, so nothing is derived from a placeholder). */
    InboxRefusal: {
      error: "not_found" | "not_ready" | "already_ratified" | "already_declined" | "not_declined" | "seq_ahead" | "thread_store_unreadable" | "inbox_not_ready" | "plan_source_unavailable";
      detail: string;
      /** Present on `plan_source_unavailable`: the outcome that refused the read, with its bounded failure reason. */
      planSource?: PlanSource;
    };
    EscalationConversation: {
      version: 1;
      issueUrl: string;
      repository: string;
      identity: {
        taskId: string;
        class: "BLOCKED" | "MANUAL" | "HARD_STOP" | "GRILL";
        cause?: "review" | "ci" | "conflict" | "stage-stall";
        prRef?: string;
      };
      threadId: string;
      revision: string;
      headline: string;
      whatHappened: string;
      recommendation: string;
      options: ({
        label: string;
        detail: string;
        executable: false;
      })[];
      source: {
        state: "current" | "stale";
        observedAt: string;
        updatedAt: string;
        revision: string;
      };
      history: "verified" | "absent" | "unavailable" | "partial";
      /** Correspondence state, separate from work completion. Archived requires an explicit agent message with question false after an operator reply. A later agent question reopens the conversation. */
      attention: "needs_input" | "waiting_for_agent" | "archived" | "unknown";
      messages: ({
        seq: number;
        from: "operator" | "daemon";
        text: string;
        ts: number;
        intentId?: string;
        sourceImported?: true;
      })[];
      canReply: boolean;
      /** True only for a current native source with positively observed absent history and unambiguous native identity. Starting is an explicit bound write; reads never create messages. */
      canStartConversation: boolean;
      /** A current native intake question bound to this preserved conversation. Its canonical feedback record must still be grilling. May enable a reply after the original escalation closes; conveys no executor authority. */
      activeQuestion?: {
        issueUrl: string;
        feedbackId: string;
        revision: string;
        seq: number;
        observedAt: string;
        updatedAt: string;
      };
      /** Verified original source text copied only when the operator explicitly starts this conversation. Earlier GitHub comments are not included. */
      initialMessage?: string;
      /** Native acceptance or decline text for recording an operator answer through the bound reply route. These are input, never task approval or repair execution. */
      recommendationReplies?: {
        accept?: string;
        decline: string;
      };
      replyUnavailableReason?: string;
      /** Advertised only by a native read that verified this conversation. Opt-in explicit wording-correction kind on the reply route; it is not a reply, clears no Action required, archives nothing and grants no authority. */
      wordingCorrection?: {
        kind: "wording_correction";
        version: 1;
      };
      details: string;
    };
    EscalationConversationRead: {
      state: "served";
      conversation: EscalationConversation;
    };
    EscalationConversationUnavailable: {
      state: "unavailable";
      reason: "invalid_request" | "wrong_repository" | "source_unavailable" | "invalid_source";
      detail: string;
    };
    EscalationConversationIndexUnavailable: {
      state: "unavailable";
      reason: "invalid_request" | "refresh_required" | "source_unavailable";
      detail: string;
    };
    EscalationConversationIndexItem: {
      /** Stable `issue:<canonical issue URL>`. */
      id: string;
      issueUrl: string;
      threadId: string | null;
      identity: {
        taskId: string;
        class: "BLOCKED" | "MANUAL" | "HARD_STOP" | "GRILL";
        cause?: string;
        prRef?: string;
      } | null;
      identityState: "verified" | "unverified";
      source: {
        kind: "saved_thread" | "board_flag" | "saved_thread_and_board_flag";
        taskId: string;
        headline: string | null;
      };
      correspondence: {
        state: "needs_input" | "waiting_for_agent" | "archived" | "unknown";
        reason?: "identity_unverified" | "history_incomplete" | "source_unverified";
      };
      history: "verified" | "partial" | "absent";
      lastActivityAt: string | null;
      messageCount: number;
      preview: {
        from: "operator" | "daemon";
        text: string;
      } | null;
    };
    EscalationConversationIndex: {
      state: "served";
      version: 1;
      repository: string;
      snapshot: {
        version: string;
        observedAt: string;
      };
      coverage: {
        state: "complete" | "partial" | "unavailable";
        sources: {
          threads: "complete" | "unavailable";
          board: "complete" | "unavailable";
        };
        truncated: boolean;
        /** Sources left out because they named conflicting or foreign conversations. */
        conflicts: number;
        incompleteHistory: number;
        /** Saved escalation threads with no source-bound issue; not listed. */
        unboundThreads: number;
        reasons: (string)[];
      };
      counts: {
        unit: "unique_conversations";
        scope: "repository_snapshot";
        complete: boolean;
        /** Null unless every source was read completely. */
        total: number | null;
        folders: {
          needs_input: number | null;
          waiting_for_agent: number | null;
          archived: number | null;
          unknown: number | null;
        };
        /** Rows on this page only; never a folder total. */
        loaded: {
          total: number;
          folders: {
            needs_input: number;
            waiting_for_agent: number;
            archived: number;
            unknown: number;
          };
        };
      };
      items: (EscalationConversationIndexItem)[];
      page: {
        limit: number;
        folder: ("needs_input" | "waiting_for_agent" | "archived" | "unknown") | (null);
        nextCursor: string | null;
      };
    };
    /** POST /v1/escalation/reply's body (src/lib/panel-actions.ts's `validateEscalationReply`). `taskId`, `class`, `cause` and `prRef` derive the escalation's thread id (`thread:<taskId>::<class>::<cause|->::<prRef|->`, src/lib/inbox-thread.ts's `deriveThreadId`). */
    EscalationReplyRequest: {
      /** Opt in to recording the verified original issue body and first answer in the native store. Requires the current canStartConversation capability and all reply binding fields. */
      startConversation?: true;
      /** Record acceptance or decline as the exact currently advertised recommendation reply. This records an answer and grants no task approval or execution. */
      recommendationResponse?: "accept" | "decline";
      taskId: string;
      class: string;
      cause?: string;
      /** A bare PR number string, as escalate.ts's `extractPrRef` keys it. */
      prRef?: string;
      /** The prose reply; must be non-blank. */
      text: string;
      /** Native issue URL; required together with expectedRevision and intentId for a bound reply. */
      issueUrl?: string;
      expectedRevision?: string;
      intentId?: string;
      /** Explicit opt-in. Records the operator's wording correction as a separate feedback receipt bound to the exact native conversation revision. Requires a bound request and `correction`; never a reply, never inferred from `text`. */
      kind?: "wording_correction";
      /** Bounded source facts. `renderedVersion` and `renderedDigest` are operator-reported context, not a server attestation of what the browser displayed. */
      correction?: {
        symptom: "stale_read" | "unauthorized_read" | "missing_diagnosis" | "unit_or_time_zone" | "denominator" | "changed_recommendation" | "reply_failed" | "reply_duplicate" | "reply_lost" | "agent_ack_vs_work" | "archive_no_more_input" | "reopened_question" | "other";
        renderedVersion: string;
        renderedDigest?: string | null;
        before: string;
        after: string;
        replayCaseIds?: (string)[];
      };
    };
    /** One clarification the reply interpreter asks (src/lib/reply-interpreter.ts's `ClarifyingQuestion`). */
    ClarifyingQuestion: {
      id: string;
      question: string;
      /** What research already established before asking. */
      established: string;
    };
    /** src/lib/reply-interpreter.ts's `InterpretReplyResult`, a union discriminated by `status`, flattened because this generator's subset has no oneOf: `question` is present exactly when `status` is `clarifying`, `unresolved` exactly when it is `exhausted`, and neither when it is `understood`. */
    ReplyInterpretation: {
      status: "understood" | "clarifying" | "exhausted";
      question?: ClarifyingQuestion;
      unresolved?: (ClarifyingQuestion)[];
    };
    /** POST /v1/escalation/reply's 200 body. `feedback` is the entry `captureFeedback` wrote (origin `ui`, keyed to the thread); `interpretation` is what the reply interpreter decided, and a clarifying question or exhaustion report has already been appended to the thread when it is not `understood`. */
    EscalationReplyResult: {
      ok: boolean;
      taskId: string;
      threadId: string;
      /** Present on a bound reply once its answer is durably stored. Does not establish fleet work. */
      saved?: {
        intentId: string;
        seq: number;
        /** The exact saved reply */
        text: string;
      };
      inputDelivery?: "recorded" | "unverified";
      work?: "not_observed";
      /** Present only for an explicit wording correction. */
      kind?: "wording_correction";
      /** A wording correction appends no reply and clears no Action required. */
      reply?: "not_recorded";
      duplicate?: boolean;
      detail?: string;
      feedback?: FeedbackEntry;
      interpretation?: ReplyInterpretation;
      /** W1-T5626: `queued` when this write's feedback record was staged under the state root for the daemon's landing sweep (W1-T5460) and is not yet on origin/main; absent when the record was not staged. */
      landing?: "queued";
    };
    /** The closed set of routes a signed escalation answer link may name, each at the write tier serve.ts registers for it (src/lib/escalate.ts's `ESCALATION_OPTION_ROUTES`). */
    EscalationOptionRoute: "/v1/manual/approve" | "/v1/drain/kick" | "/v1/drain/run" | "/v1/inbox/approve" | "/v1/skills/run" | "/v1/control/pause" | "/v1/control/resume" | "/v1/control/stop" | "/v1/escalation/mark-handled" | "/v1/questions/answer" | "/v1/drain/feedback" | "/v1/auth/scope";
    /** POST /v1/escalation/answer's 200 body. The answer is recorded as a reply on the escalation's own thread (`answered by link: <route>`); the named route is NOT executed. */
    EscalationLinkAnswerResult: {
      ok: boolean;
      escalationId: string;
      route: EscalationOptionRoute;
    };
    /** A JSON refusal from the signed escalation-link routes (src/lib/escalate.ts's `OptionLinkRefusal` plus the handler's own): `forged` (403, the signature does not verify), `bad-request` / `expired` / `already-used` (410), `invalid_request` (400, no thread store or no existing escalation thread -- the link is NOT consumed), `unavailable` (503, the signing secret could not be resolved). */
    EscalationLinkRefusal: {
      error: "bad-request" | "forged" | "expired" | "already-used" | "invalid_request" | "unavailable";
      detail: string;
    };
    /** The 403 body a HIGH-tier write returns from src/lib/service.ts's dispatch gate, before its handler runs. `forbidden` -- the credential lacks write scope (`required_scope`) or its granted write tier is below HIGH (`required_tier: high`; the bearer write token is pinned at LOW, so only a stepped-up operator session reaches HIGH). `confirm_nonce_required` -- the tier was granted but no `X-Confirm-Nonce` was presented, or the nonce was unknown, expired (5 minutes), already spent, or bound to a different method, path or raw body. W1-T4642 folded W1-T4612's `HighTierForbidden` schema into this one: the two differed only by `consequenceId`. */
    HighTierRefusal: {
      error: "forbidden" | "confirm_nonce_required";
      required_scope?: "read" | "write";
      required_tier?: "low" | "middle" | "high";
      /** Present only on POST /v1/operator-agent/consequences/decision's own missing-nonce refusal, naming the pending consequence it refused. */
      consequenceId?: string;
    };
    /** POST /v1/confirm's body (src/lib/service.ts's `validateConfirmNonceRequest`) -- names the exact HIGH-tier call the returned nonce will authorize. The nonce is consumed only by a request whose method, path and RAW body bytes equal these fields exactly. */
    ConfirmNonceRequest: {
      method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
      /** The target route's path; must start with `/`. */
      path: string;
      /** The exact raw request body the HIGH-tier call will send, byte for byte (an empty string for a call with no body). It is compared verbatim, never JSON-normalised. */
      payload: string;
    };
    /** POST /v1/confirm's 200 body. `nonce` is single-use (a wrong guess spends it too) and expires 5 minutes after issue (src/lib/service.ts's `CONFIRM_NONCE_TTL_MS`). */
    ConfirmNonceResult: {
      /** 48 hex characters; present it as the `X-Confirm-Nonce` header. */
      nonce: string;
    };
    NewPathApprovalPreviewRequest: {
      /** One machine-authored task draft, before its new_path_approval_ref is added. */
      taskYaml: string;
      approvedMissingPaths: (string)[];
    };
    NewPathApprovalPreview: {
      previewId: string;
      ref: string;
      taskId: string;
      title?: string;
      repo?: string;
      issuerId?: string;
      epoch?: number;
      policy?: string;
      instance?: string;
      audience?: string;
      intentDigest: string;
      declaredPaths: (string)[];
      missingPaths: (string)[];
      approvedMissingPaths: (string)[];
      operator: string;
      expiresAtMs: number;
    };
    NewPathApprovalConfirmRequest: {
      previewId: string;
    };
    NewPathApprovalResolveRequest: {
      ref: string;
      taskId: string;
    };
    NewPathApprovalRevokeRequest: {
      ref: string;
    };
    NewPathApprovalFacts: {
      protocol: string;
      ref: string;
      issuerId: string;
      issuerEpoch: number;
      policy: string;
      taskId: string;
      repo: string;
      instance: string;
      audience: string;
      intentDigest: string;
      declaredPaths: (string)[];
      approvedMissingPaths: (string)[];
      operator: string;
      confirmation: string;
      issuedAtMs: number;
      expiresAtMs: number;
      revoked: boolean;
    };
    NewPathApprovalRefusal: {
      error: "invalid_request" | "verified_operator_session_required" | "verified_step_up_confirmation_required" | "task_draft_unreadable" | "task_scope_unsupported" | "approval_subset_mismatch" | "preview_expired_or_wrong_actor" | "approval_audit_unavailable" | "approval_unknown" | "approval_expired" | "approval_audit_unknown";
    };
    /** POST /v1/drain/feedback's body (src/lib/panel-actions.ts's `validateDrainFeedback`) -- the post-drain rundown's one-tap verdict on one task (W1-T141). */
    DrainFeedbackRequest: {
      taskId: string;
      verdict: "good" | "wrong" | "needs-follow-up";
      drainRunId: string;
      /** W1-T435 steering note, at most 2000 characters (a longer one is a 400, never truncated). Quoted into the next fix-rung dispatch only for `wrong` or `needs-follow-up`. */
      note?: string;
    };
    DrainFeedbackResult: {
      ok: true;
      taskId: string;
      verdict: "good" | "wrong" | "needs-follow-up";
    };
    /** POST /v1/drain/kick's body (src/lib/panel-actions.ts's `validateTaskId`). `taskId` must be a non-empty id safe to embed in a marker filename: `^[A-Za-z0-9][A-Za-z0-9._-]{0,126}$` with no `..` (src/lib/fleet-control.ts's `isSafeTaskId`). */
    KickRequest: {
      taskId: string;
    };
    /** The kick marker was written. `armed` records intent only -- the daemon's own `assertRunnable`-gated dispatch (or refusal) happens at its next poll. */
    KickResult: {
      armed: true;
      taskId: string;
    };
    /** The `DRAIN_REQUESTED` marker was written; the daemon runs one dispatch cycle at its next poll. Records intent only. */
    DrainNowResult: {
      armed: true;
    };
    /** One dependency edge on a drain-preview card (src/lib/drain.ts's `DependencyEdge`). */
    DrainPreviewEdge: {
      id: string;
      /** The linked task's title, or its id when the plan does not carry it. */
      title: string;
    };
    /** One would-drain task card (src/lib/drain.ts's `DrainPreviewCard`, W1-T140). */
    DrainPreviewCard: {
      id: string;
      title: string;
      /** The task's plan `note`, or an empty string when it has none. */
      description: string;
      /** Incoming edges -- this task's own `depends_on`. */
      dependsOn: (DrainPreviewEdge)[];
      /** Outgoing edges -- tasks that DIRECTLY declare this task as a dependency (one hop). */
      dependents: (DrainPreviewEdge)[];
    };
    /** GET /v1/drain/preview's body -- the would-drain queue in dispatch order. */
    DrainPreviewResult: {
      cards: (DrainPreviewCard)[];
    };
    /** POST /v1/feedback/preview's body (src/lib/panel-graph.ts's `validatePreviewFeedback`). `replyTo`, when present, must name a feedback entry parked at `grilling`, the same rule POST /v1/feedback applies. */
    FeedbackPreviewRequest: {
      /** The draft; must be non-blank. */
      text: string;
      /** A feedback entry id; non-blank when present. */
      replyTo?: string;
    };
    /** POST /v1/feedback/preview's 200 body. `expansion` is null when no expander is wired, the expander threw, or its output failed src/lib/feedback.ts's `validateFeedbackExpansion` bounds -- fail-open, since the console files the draft plain. Nothing is filed either way. */
    FeedbackPreviewResult: {
      /** src/lib/feedback.ts's `FeedbackExpansion`. */
      expansion: {
        /** A falsifiable, plain-language headline; at most 300 characters. */
        claim: string;
        /** Only measured/verbatim specifics the operator stated; may be empty; at most 800 characters. */
        evidence: string;
        /** At most 10 directives, each at most 300 characters. */
        recon: (string)[];
        /** What observation would retire this claim; at most 300 characters. */
        falsifying_check: string;
      } | null;
    };
    /** A GitHub webhook delivery body. Its shape is GitHub's and genuinely open-ended per event; the handler reads only the two fields declared here. Anything else is carried through unread except for `check_run` classification (name, conclusion, head sha). */
    GithubWebhookPayload: {
      /** The event's action, when the event has one (`status` does not). */
      action?: string;
      repository?: {
        /** Must equal this daemon's own `owner/repo`, or the delivery is a 403. */
        full_name?: string;
      };
    };
    /** POST /v1/hooks/github's 202 body -- one of four shapes, all a 2xx so GitHub never retries: `{accepted: true}` (the sweep-wake marker was written or coalesced), `{accepted: false, reason: successful_leaf}` (semantic enforce mode: a successful leaf check run, recorded for dedup but no wake), `{duplicate: true}` (this delivery id was already seen; nothing re-written), or `{error: ignored}` (an event/action outside the allowlist; nothing written). */
    GithubWebhookReceipt: {
      accepted?: boolean;
      reason?: "successful_leaf";
      duplicate?: true;
      error?: "ignored";
    };
    /** POST /v1/hooks/github's refusal body (src/lib/github-event-wake.ts's `createGitHubEventWakeHandler`), checked in this order: `webhook_not_configured` (503, no secret configured -- the route ships dark), `body_too_large` (413, over 1 MiB), `invalid_signature` (401), `invalid_json` (400), `repository_mismatch` (403), `missing_delivery_id` (400). */
    GithubWebhookRefusal: {
      error: "webhook_not_configured" | "body_too_large" | "invalid_signature" | "invalid_json" | "repository_mismatch" | "missing_delivery_id";
    };
    /** POST /v1/merge-hold's body (src/lib/panel-actions.ts's `validateConsoleMergeHold`). Unknown fields are refused. There is deliberately no identity field: the recorded `by` is the authenticated caller, never the payload. */
    MergeHoldRequest: {
      action: "engage" | "release";
      /** Non-blank; stored trimmed. */
      reason: string;
      /** A positive integer. Omitted means the whole fleet. */
      prNumber?: number;
      /** A `W1-T<n>` id -- board enrichment only, valid only with `prNumber`. */
      taskId?: string;
    };
    /** The current durable merge hold for a scope (src/lib/review.ts's `AutomergeHold`). */
    AutomergeHold: {
      by: string;
      reason: string;
    };
    /** src/lib/operator-merge-hold.ts's `OperatorMergeHoldResult`. A release of an already-clear scope is an idempotent no-op: `written: false` and neither `prior` nor `current`. */
    MergeHoldResult: {
      action: "engage" | "release";
      /** `the whole fleet` or `PR #<n>`. */
      scope: string;
      written: boolean;
      prior?: AutomergeHold;
      current?: AutomergeHold;
    };
    /** POST /v1/merge-hold's 403 body: the dispatch gate's HIGH-tier refusals (see HighTierRefusal), plus `bearer_provenance_required` from the handler itself when the caller's identity resolves to `unknown`, so no hold is ever written anonymously. */
    MergeHoldRefusal: {
      error: "forbidden" | "confirm_nonce_required" | "bearer_provenance_required";
      required_scope?: "read" | "write";
      required_tier?: "low" | "middle" | "high";
    };
    /** One provenance-stamped operator guidance note (src/lib/operator-notes.ts's `OperatorNoteEntry`). */
    OperatorNote: {
      /** Stamped server-side at write time, never client-supplied. */
      ts: string;
      taskId: string;
      author: string;
      note: string;
    };
    /** GET /v1/operator-notes's body -- only the notes scoped to exactly `taskId`, oldest first; an empty list when none exist. */
    OperatorNotesResult: {
      taskId: string;
      notes: (OperatorNote)[];
    };
    /** POST /v1/operator-notes/add's body (src/lib/operator-notes.ts's `validateAddOperatorNote`). `taskId` must be a safe task id (src/lib/fleet-control.ts's `isSafeTaskId`); `author` and `note` must be non-blank and are stored trimmed. */
    AddOperatorNoteRequest: {
      taskId: string;
      author: string;
      note: string;
    };
    AddOperatorNoteResult: {
      ok: true;
      taskId: string;
      author: string;
      ts: string;
    };
    /** The note store could not be appended to; nothing was ledgered. */
    OperatorNoteWriteFailure: {
      error: "write_failed";
    };
    /** POST /v1/judge-labels's body (src/lib/judge-calibration.ts's `validateJudgeLabelBody`). `verdictRef` must match `JUDGE_VERDICT_REF_RE` (`jv-` and 16 lowercase hex digits, as judge-calibration-v1's `sample[].verdictRef` carries it); `labeller` must be non-blank and is stored trimmed. Any timestamp in the body is ignored. */
    RecordJudgeLabelRequest: {
      verdictRef: string;
      label: "pass" | "fail";
      labeller: string;
    };
    RecordJudgeLabelResult: {
      ok: true;
      verdictRef: string;
      label: "pass" | "fail";
      labeller: string;
      labelledAt: string;
      /** Whether `verdictRef` is in the labelling queue the last analytics refresh drew. `sample-unavailable` when no refresh has drawn one yet. */
      sampleMembership: "in-sample" | "out-of-sample" | "sample-unavailable";
    };
    /** The judge label store could not be read or written; nothing was ledgered. */
    JudgeLabelWriteFailure: {
      error: "write_failed";
    };
    /** POST /v1/policy/daily-cost-ceiling's body. The route adds no bounds check of its own: the store refuses a non-finite value or one outside plan/policy.yaml's `sweep.dailyCostCeilingUsd` bound with a 400, never clamping it. */
    SetDailyCostCeilingRequest: {
      usd: number;
    };
    /** The RESOLVED effective ceiling after the write (src/lib/policy.ts's `resolveDailyCostCeiling`), never the input echoed back. `provenance: default` after a set means the store could not honour it. */
    DailyCostCeilingResult: {
      ok: true;
      usd: number;
      provenance: "overridden" | "default";
      /** plan/policy.yaml's committed default, carried so an override shows what it replaced. */
      committedDefaultUsd: number;
    };
    /** POST /v1/policy/provider-routing's body (src/lib/provider-routing-policy.ts's `ProviderRoutingPolicyOverrideInput`; the store is the one schema authority, so every rule below is a 400 from it). Exactly these keys -- `codexModelPreference` may be omitted (legacy payload, automatic selection). `enabledProviders` is non-empty, duplicate-free and a subset of the committed host config; `preference` is `automatic` or an enabled, unparked provider; `reservePercent` is 0-50; `expiresAt` is a canonical ISO timestamp in the future and at most 24 hours away; each park names an enabled provider once with an `until` in the future and no later than `expiresAt`, and at least one provider stays unparked; a Codex model preference needs Codex enabled and unparked, and must match a fresh, mapped, eligible option in the daemon's Codex model inventory. */
    ProviderRoutingPolicyOverrideRequest: {
      enabledProviders: ("claude" | "codex" | "cash" | "openweight")[];
      preference: "automatic" | "claude" | "codex" | "cash" | "openweight";
      reservePercent: number;
      parks: (ProviderPark)[];
      codexModelPreference?: {
        capability: "economy" | "balanced" | "frontier";
        effort: string;
        model: string;
      } | null;
      expiresAt: string;
    };
    /** The committed host policy an override narrows (src/lib/provider-routing-policy.ts's `CommittedProviderRoutingPolicy`). */
    CommittedProviderRoutingPolicy: {
      enabledProviders: ("claude" | "codex" | "cash" | "openweight")[];
      preference: "automatic";
      reservePercent: number;
      /** Always empty -- the committed policy parks nothing. */
      parks: (ProviderPark)[];
      /** Always null -- the committed policy selects Codex models automatically. */
      codexModelPreference: Record<string, never> | null;
    };
    /** The policy the next dispatch will use (src/lib/provider-routing-policy.ts's `resolveProviderRoutingPolicy`). Every invalid stored state fails closed to the committed config with `provenance: default` and a `fallback.reason`. */
    EffectiveProviderRoutingPolicy: {
      provenance: "default" | "overridden";
      committed: CommittedProviderRoutingPolicy;
      enabledProviders: ("claude" | "codex" | "cash" | "openweight")[];
      /** Enabled providers after active parks are applied. */
      routableProviders: ("claude" | "codex" | "cash" | "openweight")[];
      preference: "automatic" | "claude" | "codex" | "cash" | "openweight";
      reservePercent: number;
      /** Only parks still active at resolution time. */
      parks: (ProviderPark)[];
      codexModelPreference?: CodexModelPreference;
      overrideExpiresAt?: string;
      writtenAt?: string;
      writerFingerprint?: string;
      fallback?: {
        reason: "unreadable" | "malformed" | "unsupported-version" | "expired" | "incompatible-with-config";
      };
    };
    /** The resolved policy after a set or clear; it takes effect on the next dispatch, not in flight. */
    ProviderRoutingPolicyWriteResult: {
      ok: true;
      effective: "next dispatch";
      policy: EffectiveProviderRoutingPolicy;
    };
    /** A provider-routing policy write refused before anything was written or cleared. `invalid_request` (400, the body failed the store's validation), `codex_model_not_eligible` (400, the requested Codex model is not a fresh, mapped, eligible option), `provider_policy_unavailable` (409, the daemon has not published a committed provider-policy projection yet), `codex_model_inventory_stale` (409, a Codex model preference needs a fresh daemon-written model inventory). */
    ProviderRoutingPolicyRefusal: {
      error: "invalid_request" | "codex_model_not_eligible" | "provider_policy_unavailable" | "codex_model_inventory_stale";
      detail?: string;
    };
    /** POST /v1/quiet-hours's body (src/lib/panel-actions.ts's `validateQuietHours`). */
    QuietHoursRequest: {
      enabled: boolean;
    };
    /** The quiet-hours flag as written. */
    QuietHoursResult: {
      quietHours: boolean;
    };
    CodeHealthImprovementFollowUp: {
      state: "reported" | "partial" | "unavailable" | "not_collected";
      expectedScopes: number;
      observedScopes: number;
      totalKnown: number;
      moreAvailable: boolean;
      reason: string | null;
      items: ({
        instance: string;
        assessment: SavedImprovementEffect;
        currentEvidence: {
          state: "matches_latest_analysis" | "newer_analysis_available" | "collection_failed" | "collection_unavailable" | "analysis_behind_current_revision" | "older_measurement" | "not_measured" | "not_collected";
          reason: string;
        };
      })[];
    };
    /** A bounded saved producer assessment of a static code-quality improvement. Reads do not reverify merges or refresh measurement clocks. Helped describes the targeted rule findings only; no causal or delivery-time benefit is established. */
    SavedImprovementEffect: {
      version: "improvement-effect-v1";
      verification: "reported-producer-assessment";
      repository: string;
      opportunityId: string;
      threadId: string;
      baselineSnapshotId: string;
      taskIds: (string)[];
      planPrUrl: (string) | (null);
      expectedEffect: string;
      stage: "conversation_saved" | "plan_pr_opened" | "tasks_filed" | "merged" | "measured";
      verdict: "helped" | "hurt" | "unchanged" | "insufficient_evidence";
      reason: string;
      evaluatedAt: string;
      measuredAt: (string) | (null);
      freshness: "fresh" | "stale" | "not_collected";
      observed: ({
        before: number;
        after: number;
        denominator: number;
      }) | (null);
      observationWindow: ({
        before: string;
        after: string;
      }) | (null);
      afterSnapshotId: (string) | (null);
      analyzedSha: (string) | (null);
      mergePrUrls: (string)[];
      causalClaim: false;
    };
  };
  securitySchemes: {
    /** Read-scoped bearer token. Grants GET access to read-scoped routes and SSE streams. A write-scoped token also satisfies this scope (write is a superset of read). */
    bearerRead: { type: "http"; scheme: "bearer" };
    /** Write-scoped bearer token. Required for any route whose `scope` is `write` (src/lib/service.ts's `Scope`). */
    bearerWrite: { type: "http"; scheme: "bearer" };
    /** W1-T4383 ingest-only bearer token (src/lib/service.ts's `ingestTokenProvider`). Grants exactly POST /v1/incidents/events and POST /v1/console/telemetry, and falls through to 401 on every other route. */
    bearerIngest: { type: "http"; scheme: "bearer" };
  };
}

export interface paths {
  "/v1/improvements/threads": {
    post: {
      responses: {
          "200": ImprovementSavedResult;
          "400": (ImprovementFailure) | (Error);
          "401": Error;
          "403": Error;
          "409": ImprovementFailure;
          "500": Error;
          "503": ImprovementFailure;
        };
    };
  };
  "/v1/improvements/thread": {
    get: {
      responses: {
          "200": ImprovementThreadView;
          "400": (ImprovementFailure) | (Error);
          "401": Error;
          "403": Error;
          "409": ImprovementFailure;
          "500": Error;
          "503": ImprovementFailure;
        };
    };
  };
  "/v1/improvements/threads/draft": {
    post: {
      responses: {
          "202": ImprovementActionRequested;
          "400": (ImprovementFailure) | (Error);
          "401": Error;
          "403": Error;
          "409": ImprovementFailure;
          "500": Error;
          "503": ImprovementFailure;
        };
    };
  };
  "/v1/improvements/threads/file": {
    post: {
      responses: {
          "202": ImprovementActionRequested;
          "400": (ImprovementFailure) | (Error);
          "401": Error;
          "403": HighTierRefusal;
          "409": ImprovementFailure;
          "500": Error;
          "503": ImprovementFailure;
        };
    };
  };
  "/v1/improvements/action": {
    get: {
      responses: {
          "200": ImprovementActionObserved;
          "400": (ImprovementFailure) | (Error);
          "401": Error;
          "403": Error;
          "409": ImprovementFailure;
          "500": Error;
          "503": ImprovementFailure;
        };
    };
  };
  "/v1/products": {
    get: {
      responses: {
          "200": (ProductListResponse) | (ProductReadResponse) | (ProductReceiptResponse);
          "400": ProductError;
          "401": ProductAccessError;
          "403": (ProductError) | (ProductAccessError);
          "404": ProductError;
          "503": ProductError;
        };
    };
    post: {
      responses: {
          "200": ProductWriteResponse;
          "400": ProductError;
          "401": ProductAccessError;
          "403": (ProductError) | (ProductAccessError);
          "404": ProductError;
          "409": ProductError;
          "413": ProductError;
          "503": ProductError;
        };
    };
  };
  "/v1/products/research": {
    post: {
      responses: {
          "200": ProductResearchResponse;
          "400": ProductResearchError;
          "401": ProductAccessError;
          "403": (ProductResearchError) | (ProductAccessError);
          "404": ProductResearchError;
          "409": ProductResearchError;
          "413": ProductResearchError;
          "503": ProductResearchError;
        };
    };
  };
  "/v1/products/repository": {
    post: {
      responses: {
          "200": ProductRepositoryResponse;
          "400": ProductRepositoryError;
          "401": ProductRepositoryAccessError;
          "403": (ProductRepositoryError) | (ProductRepositoryAccessError);
          "404": ProductRepositoryError;
          "409": ProductRepositoryError;
          "413": ProductRepositoryError;
          "503": ProductRepositoryError;
        };
    };
  };
  "/v1/products/repository-preview": {
    get: {
      responses: {
          "200": ProductRepositoryPreview;
          "400": ProductRepositoryError;
          "401": ProductAccessError;
          "403": (ProductRepositoryError) | (ProductAccessError);
          "404": ProductRepositoryError;
          "503": ProductRepositoryError;
        };
    };
  };
  "/v1/products/deployment": {
    post: {
      responses: {
          "200": ProductDeploymentResponse;
          "400": ProductDeploymentError;
          "401": ProductAccessError;
          "403": (ProductDeploymentError) | (ProductAccessError);
          "404": ProductDeploymentError;
          "409": ProductDeploymentError;
          "413": ProductDeploymentError;
          "503": ProductDeploymentError;
        };
    };
  };
  "/v1/products/evaluation": {
    post: {
      responses: {
          "200": ProductEvaluationResponse;
          "400": ProductEvaluationError;
          "401": ProductAccessError;
          "403": (ProductEvaluationError) | (ProductAccessError);
          "404": ProductEvaluationError;
          "409": ProductEvaluationError;
          "413": ProductEvaluationError;
          "503": ProductEvaluationError;
        };
    };
  };
  "/v1/products/case": {
    post: {
      responses: {
          "200": ProductCaseResponse;
          "400": ProductCaseError;
          "401": ProductBuildAccessError;
          "403": (ProductCaseError) | (ProductBuildAccessError);
          "404": ProductCaseError;
          "409": ProductCaseError;
          "413": ProductCaseError;
          "503": ProductCaseError;
        };
    };
  };
  "/v1/products/build": {
    post: {
      responses: {
          "200": ProductBuildResponse;
          "400": ProductBuildError;
          "401": ProductBuildAccessError;
          "403": (ProductBuildError) | (ProductBuildAccessError);
          "404": ProductBuildError;
          "409": ProductBuildError;
          "413": ProductBuildError;
          "503": ProductBuildError;
        };
    };
  };
  "/v1/analytics": {
    get: {
      responses: {
          "200": (BenchmarkQualityProjection) | (RoutingPoolProjection) | (OtherAnalyticsProjection);
          "401": Error;
          "403": Error;
        };
    };
  };
  "/v1/provider-auth": {
    get: {
      responses: {
          "200": ProviderAuthProjection;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
        };
    };
    post: {
      responses: {
          "200": ProviderAuthProjection;
          "400": Error;
          "401": Error;
          "403": Error;
        };
    };
    delete: {
      responses: {
          "200": ProviderAuthProjection;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
        };
    };
    patch: {
      responses: {
          "200": ProviderAuthProjection;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
          "409": Error;
        };
    };
  };
  "/v1/onboarding/repositories": {
    get: {
      responses: {
          "200": {
            state: "verified";
            source: "fleet-app-installation" | "daemon-user-token";
            observed_at: string;
            repositories: (string)[];
            total_count: number;
          };
          "401": Error;
          "403": Error;
          "503": {
            state: "unavailable";
            reason: "github_read_failed" | "incomplete_or_invalid_listing";
          };
        };
    };
  };
  "/v1/repos": {
    get: {
      responses: {
          "200": RepoDashboardResult;
          "401": Error;
          "403": Error;
          "404": Error;
        };
    };
  };
  "/v1/repos/summary": {
    get: {
      responses: {
          "200": RepoDashboardResult;
          "401": Error;
          "403": Error;
          "404": Error;
        };
    };
  };
  "/v1/registry": {
    get: {
      responses: {
          "200": RegistryResult;
          "401": Error;
          "403": Error;
          "503": RegistryUnavailable;
        };
    };
  };
  "/v1/status": {
    get: {
      responses: {
          "200": StatusSnapshot;
          "401": Error;
          "403": Error;
          "404": Error;
        };
    };
  };
  "/v1/control/pause": {
    post: {
      responses: {
          "200": PauseResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
        };
    };
  };
  "/v1/control/resume": {
    post: {
      responses: {
          "200": ResumeResult;
          "401": Error;
          "403": Error;
          "404": Error;
        };
    };
  };
  "/v1/control/stop": {
    post: {
      responses: {
          "200": StopResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
        };
    };
  };
  "/v1/control/assistant-action": {
    post: {
      responses: {
          "200": AssistantControlReceipt;
          "202": AssistantControlUnknown;
          "400": Error;
          "401": Error;
          "403": Error;
          "409": undefined;
          "503": AssistantControlUnknown;
        };
    };
  };
  "/v1/control/assistant-action/status": {
    get: {
      responses: {
          "200": AssistantControlCapability;
          "401": Error;
          "403": Error;
        };
    };
  };
  "/v1/control/assistant-action/receipt": {
    get: {
      responses: {
          "200": AssistantControlReceipt;
          "202": AssistantControlLookup;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": AssistantControlLookup;
          "409": AssistantControlLookup;
          "503": AssistantControlLookup;
        };
    };
  };
  "/v1/control/assistant-action/discovery": {
    get: {
      responses: {
          "200": AssistantActionDiscovery;
          "400": Error;
          "401": Error;
          "403": Error;
          "503": AssistantActionDiscovery;
        };
    };
  };
  "/v1/questions/answer": {
    post: {
      responses: {
          "200": AnswerQuestionResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
        };
    };
  };
  "/v1/manual/approve": {
    post: {
      responses: {
          "200": ApproveManualResult;
          "400": Error;
          "401": Error;
          "403": HighTierRefusal;
          "404": Error;
        };
    };
  };
  "/v1/pr-actions": {
    post: {
      responses: {
          "200": PrActionResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
          "409": PrActionSwitchedOff;
        };
    };
  };
  "/v1/escalation/mark-handled": {
    post: {
      responses: {
          "200": MarkEscalationHandledResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
        };
    };
  };
  "/v1/feedback": {
    get: {
      responses: {
          "200": FeedbackInboxResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
        };
    };
    post: {
      responses: {
          "200": SubmitFeedbackResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
          "503": Error;
        };
    };
  };
  "/v1/i/{instance}/product-notes": {
    get: {
      responses: {
          "200": ProductNotesResult;
          "401": Error;
          "403": Error;
          "404": Error;
        };
    };
    post: {
      responses: {
          "200": SubmitProductNoteResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
          "409": Error;
        };
    };
  };
  "/v1/trace": {
    get: {
      responses: {
          "200": TraceResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
          "503": Error;
        };
    };
  };
  "/v1/operator-activity": {
    get: {
      responses: {
          "200": OperatorActivityResult;
          "401": Error;
          "403": Error;
        };
    };
  };
  "/v1/action-results": {
    get: {
      responses: {
          "200": ExternalActionResultsEnvelope;
          "400": Error;
          "401": Error;
          "403": Error;
        };
    };
  };
  "/v1/feedback/decision": {
    post: {
      responses: {
          "200": ProposalDecisionResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
          "503": Error;
        };
    };
  };
  "/v1/operator-agent/context": {
    get: {
      responses: {
          "200": ContextList;
          "401": Error;
          "403": Error;
        };
    };
    post: {
      responses: {
          "200": OperatorAgentWriteResult;
          "201": OperatorAgentWriteResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "409": Error;
        };
    };
  };
  "/v1/operator-agent/context/revoke": {
    post: {
      responses: {
          "200": ContextReceiptResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
          "409": Error;
        };
    };
  };
  "/v1/operator-agent/context/delete": {
    post: {
      responses: {
          "200": ContextReceiptResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
        };
    };
  };
  "/v1/context-controls/inventory": {
    get: {
      responses: {
          "200": ContextControlsInventoryList;
          "400": Error;
          "401": Error;
          "403": Error;
        };
    };
  };
  "/v1/context-controls/forget": {
    post: {
      responses: {
          "200": ContextReceiptResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
        };
    };
  };
  "/v1/context-controls/revoke": {
    post: {
      responses: {
          "200": ContextReceiptResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
          "409": Error;
        };
    };
  };
  "/v1/context-controls/export": {
    get: {
      responses: {
          "200": ContextExportResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "409": ContextExportResult;
        };
    };
  };
  "/v1/i/{instance}/control/assistant-action": {
    post: {
      responses: {
          "200": AssistantControlReceipt;
          "202": AssistantControlUnknown;
          "400": Error;
          "401": Error;
          "403": Error;
          "409": undefined;
          "503": AssistantControlUnknown;
        };
    };
  };
  "/v1/i/{instance}/control/assistant-action/status": {
    get: {
      responses: {
          "200": AssistantControlCapability;
          "401": Error;
          "403": Error;
        };
    };
  };
  "/v1/i/{instance}/control/assistant-action/receipt": {
    get: {
      responses: {
          "200": AssistantControlReceipt;
          "202": AssistantControlLookup;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": AssistantControlLookup;
          "409": AssistantControlLookup;
          "503": AssistantControlLookup;
        };
    };
  };
  "/v1/i/{instance}/control/assistant-action/discovery": {
    get: {
      responses: {
          "200": AssistantActionDiscovery;
          "400": Error;
          "401": Error;
          "403": Error;
          "503": AssistantActionDiscovery;
        };
    };
  };
  "/v1/i/{instance}/operator-agent/ask": {
    post: {
      responses: {
          "200": OperatorAgentAnswer;
          "400": Error;
          "401": Error;
          "403": Error;
          "503": InstanceUnavailable;
        };
    };
  };
  "/v1/i/{instance}/manual/approve": {
    post: {
      responses: {
          "200": ApproveManualResult;
          "400": Error;
          "401": Error;
          "403": HighTierRefusal;
          "503": InstanceUnavailable;
        };
    };
  };
  "/v1/i/{instance}/escalation/mark-handled": {
    post: {
      responses: {
          "200": MarkEscalationHandledResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "503": InstanceUnavailable;
        };
    };
  };
  "/v1/operator-agent/ask": {
    post: {
      responses: {
          "200": OperatorAgentAnswer;
          "400": Error;
          "401": Error;
          "403": Error;
        };
    };
  };
  "/v1/operator-agent/action-handoff/prepare": {
    post: {
      responses: {
          "200": OperatorAgentActionHandoffPreview;
          "201": OperatorAgentActionHandoffPreview;
          "400": OperatorAgentActionHandoffRefusal;
          "401": Error;
          "403": OperatorAgentActionHandoffRefusal;
          "409": OperatorAgentActionHandoffRefusal;
          "503": OperatorAgentActionHandoffRefusal;
        };
    };
  };
  "/v1/operator-agent/action-handoff/execute": {
    post: {
      responses: {
          "200": OperatorAgentActionHandoffReceipt;
          "202": OperatorAgentActionHandoffReceipt;
          "400": OperatorAgentActionHandoffRefusal;
          "401": Error;
          "403": OperatorAgentActionHandoffRefusal;
          "404": OperatorAgentActionHandoffRefusal;
          "409": OperatorAgentActionHandoffRefusal;
          "503": OperatorAgentActionHandoffRefusal;
        };
    };
  };
  "/v1/operator-agent/proposals": {
    get: {
      responses: {
          "200": OperatorAgentProposalList;
          "401": Error;
          "403": Error;
        };
    };
    post: {
      responses: {
          "200": OperatorAgentWriteResult;
          "201": OperatorAgentWriteResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "409": Error;
        };
    };
  };
  "/v1/operator-agent/proposals/decision": {
    post: {
      responses: {
          "200": OperatorAgentWriteResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
          "409": Error;
        };
    };
  };
  "/v1/operator-agent/proposals/outcome": {
    post: {
      responses: {
          "200": OperatorAgentWriteResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
          "409": Error;
        };
    };
  };
  "/v1/operator-agent/settings": {
    get: {
      responses: {
          "200": OperatorAgentSettingsResult;
          "401": Error;
          "403": Error;
        };
    };
    post: {
      responses: {
          "200": OperatorAgentSettingsResult;
          "400": Error;
          "401": Error;
          "403": Error;
        };
    };
  };
  "/v1/operator-agent/preferences": {
    get: {
      responses: {
          "200": OperatorPreferenceList;
          "400": Error;
          "401": Error;
          "403": Error;
        };
    };
  };
  "/v1/operator-agent/preferences/propose": {
    post: {
      responses: {
          "200": OperatorPreferenceProposalResult;
          "201": OperatorPreferenceProposalResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "409": OperatorPreferenceRefusal;
          "503": undefined;
        };
    };
  };
  "/v1/operator-agent/preferences/accept": {
    post: {
      responses: {
          "200": OperatorPreferenceReceipt;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": OperatorPreferenceRefusal;
          "409": OperatorPreferenceRefusal;
        };
    };
  };
  "/v1/operator-agent/preferences/reject": {
    post: {
      responses: {
          "200": OperatorPreferenceReceipt;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": OperatorPreferenceRefusal;
          "409": OperatorPreferenceRefusal;
        };
    };
  };
  "/v1/operator-agent/preferences/correct": {
    post: {
      responses: {
          "200": OperatorPreferenceReceipt;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": OperatorPreferenceRefusal;
          "409": OperatorPreferenceRefusal;
        };
    };
  };
  "/v1/operator-agent/preferences/opt-out": {
    post: {
      responses: {
          "200": OperatorPreferenceReceipt;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": OperatorPreferenceRefusal;
          "409": OperatorPreferenceRefusal;
        };
    };
  };
  "/v1/operator-agent/preferences/delete": {
    post: {
      responses: {
          "200": OperatorPreferenceReceipt;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": OperatorPreferenceRefusal;
          "409": OperatorPreferenceRefusal;
        };
    };
  };
  "/v1/operator-agent/experiments": {
    get: {
      responses: {
          "200": OperatorAgentExperimentList;
          "401": Error;
          "403": Error;
        };
    };
    post: {
      responses: {
          "200": undefined;
          "201": undefined;
          "400": Error;
          "401": Error;
          "403": Error;
          "409": Error;
        };
    };
  };
  "/v1/operator-agent/experiments/decision": {
    post: {
      responses: {
          "200": undefined;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
          "409": Error;
        };
    };
  };
  "/v1/operator-agent/experiments/outcome": {
    post: {
      responses: {
          "200": undefined;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
          "409": Error;
        };
    };
  };
  "/v1/operator-agent/experiments/rollback": {
    post: {
      responses: {
          "200": OperatorAgentWriteResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
          "409": Error;
        };
    };
  };
  "/v1/operator-agent/promotions": {
    get: {
      responses: {
          "200": OperatorAgentPromotionList;
          "401": Error;
          "403": Error;
        };
    };
    post: {
      responses: {
          "200": undefined;
          "201": undefined;
          "400": Error;
          "401": Error;
          "403": Error;
          "409": Error;
        };
    };
  };
  "/v1/operator-agent/promotions/replay": {
    post: {
      responses: {
          "200": undefined;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
          "409": Error;
        };
    };
  };
  "/v1/operator-agent/promotions/decision": {
    post: {
      responses: {
          "200": undefined;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
          "409": Error;
        };
    };
  };
  "/v1/operator-agent/promotions/advance": {
    post: {
      responses: {
          "200": undefined;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
          "409": Error;
        };
    };
  };
  "/v1/operator-agent/promotions/rollback": {
    post: {
      responses: {
          "200": undefined;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
          "409": Error;
        };
    };
  };
  "/v1/operator-agent/consequence/preflight": {
    post: {
      responses: {
          "200": undefined;
          "400": Error;
          "401": Error;
          "403": Error;
          "409": undefined;
        };
    };
  };
  "/v1/operator-agent/consequences": {
    get: {
      responses: {
          "200": OperatorAgentPendingConsequenceRead;
          "401": Error;
          "403": Error;
        };
    };
    put: {
      responses: {
          "401": Error;
          "403": Error;
          "405": OperatorAgentConsequencesReadOnlyRefusal;
        };
    };
    post: {
      responses: {
          "401": Error;
          "403": Error;
          "405": OperatorAgentConsequencesReadOnlyRefusal;
        };
    };
    delete: {
      responses: {
          "401": Error;
          "403": Error;
          "405": OperatorAgentConsequencesReadOnlyRefusal;
        };
    };
    patch: {
      responses: {
          "401": Error;
          "403": Error;
          "405": OperatorAgentConsequencesReadOnlyRefusal;
        };
    };
  };
  "/v1/operator-agent/consequences/decision": {
    post: {
      responses: {
          "200": OperatorAgentConsequenceDecisionResult;
          "400": Error;
          "401": Error;
          "403": HighTierRefusal;
          "404": OperatorAgentConsequenceDecisionRefusal;
          "409": OperatorAgentConsequenceDecisionRefusal;
        };
    };
  };
  "/v1/operator-agent/delegation/handoff": {
    post: {
      responses: {
          "200": OperatorAgentDelegationHandoffResult;
          "400": Error;
          "401": Error;
          "403": HighTierRefusal;
          "409": OperatorAgentDelegationHandoffRefusal;
          "423": EmergencyStopAdmissionRefusal;
        };
    };
  };
  "/v1/automation/triggers": {
    get: {
      responses: {
          "200": AutomationTriggerHistory;
          "401": Error;
          "403": Error;
        };
    };
  };
  "/v1/automation/triggers/run": {
    post: {
      responses: {
          "200": AutomationTriggerSubmission;
          "202": AutomationTriggerSubmission;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": AutomationTriggerSubmission;
          "409": AutomationTriggerSubmission;
          "503": AutomationTriggerSubmission;
        };
    };
  };
  "/v1/automation/triggers/activation": {
    post: {
      responses: {
          "200": undefined;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": undefined;
          "503": undefined;
        };
    };
  };
  "/v1/automation/triggers/replay": {
    post: {
      responses: {
          "200": AutomationTriggerSubmission;
          "202": AutomationTriggerSubmission;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": AutomationTriggerSubmission;
          "409": AutomationTriggerSubmission;
          "503": AutomationTriggerSubmission;
        };
    };
  };
  "/v1/operator-agent/actions": {
    get: {
      responses: {
          "200": OperatorAgentActionList;
          "401": Error;
          "403": Error;
        };
    };
    post: {
      responses: {
          "200": undefined;
          "201": undefined;
          "400": Error;
          "401": Error;
          "403": Error;
          "409": Error;
        };
    };
  };
  "/v1/operator-agent/actions/decision": {
    post: {
      responses: {
          "200": undefined;
          "400": Error;
          "401": Error;
          "403": HighTierRefusal;
          "404": Error;
          "409": Error;
        };
    };
  };
  "/v1/operator-agent/actions/preflight": {
    post: {
      responses: {
          "200": OperatorAgentActionPreflightResponse;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
        };
    };
  };
  "/v1/operator-agent/actions/execute": {
    post: {
      responses: {
          "200": OperatorAgentActionStepResult;
          "202": OperatorAgentActionStepResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
          "409": OperatorAgentActionStepResult;
          "423": EmergencyStopAdmissionRefusal;
        };
    };
  };
  "/v1/operator-agent/actions/execute-high": {
    post: {
      responses: {
          "200": OperatorAgentActionStepResult;
          "202": OperatorAgentActionStepResult;
          "400": Error;
          "401": Error;
          "403": HighTierRefusal;
          "404": Error;
          "409": OperatorAgentActionStepResult;
          "423": EmergencyStopAdmissionRefusal;
        };
    };
  };
  "/v1/operator-agent/actions/complete": {
    post: {
      responses: {
          "200": OperatorAgentActionStepResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
          "409": OperatorAgentActionStepResult;
        };
    };
  };
  "/v1/operator-agent/actions/rollback": {
    post: {
      responses: {
          "200": OperatorAgentActionStepResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
          "409": OperatorAgentActionStepResult;
        };
    };
  };
  "/v1/operator-agent/delegations": {
    get: {
      responses: {
          "200": DelegationProfileList;
          "401": Error;
          "403": Error;
        };
    };
    post: {
      responses: {
          "201": DelegationProfileIssueResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "409": Error;
        };
    };
  };
  "/v1/operator-agent/delegations/decision": {
    post: {
      responses: {
          "200": DelegationDecisionResult;
          "400": Error;
          "401": Error;
          "403": HighTierRefusal;
          "404": Error;
          "409": Error;
        };
    };
  };
  "/v1/operator-agent/delegations/replace": {
    post: {
      responses: {
          "201": DelegationReplaceResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
          "409": Error;
        };
    };
  };
  "/v1/operator-agent/intent-plans": {
    get: {
      responses: {
          "200": IntentPlanList;
          "401": Error;
          "403": Error;
        };
    };
    post: {
      responses: {
          "200": IntentPlanProposeResult;
          "201": IntentPlanProposeResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "409": Error;
        };
    };
  };
  "/v1/operator-agent/intent-plans/decision": {
    post: {
      responses: {
          "200": IntentPlanDecisionResult;
          "202": IntentPlanDecisionResult;
          "400": Error;
          "401": Error;
          "403": HighTierRefusal;
          "404": Error;
          "409": IntentPlanDecisionRefusal;
        };
    };
  };
  "/v1/operator-agent/emergency/clear": {
    post: {
      responses: {
          "200": EmergencyStopClearResult;
          "400": Error;
          "401": Error;
          "403": HighTierRefusal;
          "404": Error;
          "409": EmergencyStopClearRefusal;
        };
    };
  };
  "/v1/operator-agent/emergency/status": {
    get: {
      responses: {
          "200": EmergencyStopStatusResult;
          "401": Error;
          "403": Error;
        };
    };
  };
  "/v1/operator-agent/emergency/stop": {
    post: {
      responses: {
          "201": EmergencyStopIssueResult;
          "400": Error;
          "401": Error;
          "403": HighTierRefusal;
        };
    };
  };
  "/v1/operator-agent/follow-ups": {
    get: {
      responses: {
          "200": FollowUpList;
          "401": Error;
          "403": Error;
        };
    };
  };
  "/v1/operator-agent/follow-ups/decision": {
    post: {
      responses: {
          "200": FollowUpDecisionResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
          "409": Error;
        };
    };
  };
  "/v1/skills": {
    get: {
      responses: {
          "200": SkillsListResult;
          "401": Error;
          "403": Error;
          "404": Error;
        };
    };
  };
  "/v1/skills/run": {
    post: {
      responses: {
          "200": RunSkillResult;
          "400": Error;
          "401": Error;
          "403": HighTierRefusal;
          "404": Error;
        };
    };
  };
  "/v1/status/stream": {
    get: {
      responses: {
          "200": undefined;
          "401": Error;
          "403": Error;
          "404": Error;
        };
    };
  };
  "/v1/version": {
    get: {
      responses: {
          "200": VersionResult;
          "401": Error;
          "403": Error;
        };
    };
  };
  "/v1/route-reads": {
    get: {
      responses: {
          "200": RouteReadsResult;
          "401": Error;
          "403": Error;
        };
    };
  };
  "/v1/views/nav-badge": {
    get: {
      responses: {
          "200": NavBadgeView;
          "304": undefined;
          "400": Error;
          "401": Error;
          "403": Error;
        };
    };
  };
  "/v1/views/daily-progress": {
    get: {
      responses: {
          "200": DailyProgressView;
          "304": undefined;
          "400": undefined;
          "401": Error;
          "403": Error;
          "404": undefined;
          "503": undefined;
        };
    };
  };
  "/v1/views/analytics": {
    get: {
      responses: {
          "200": AnalyticsView;
          "304": undefined;
          "401": Error;
          "403": Error;
        };
    };
  };
  "/v1/views/read-model": {
    get: {
      responses: {
          "200": ReadModelStatusView;
          "304": undefined;
          "401": Error;
          "403": Error;
          "404": undefined;
        };
    };
  };
  "/v1/views/code-health": {
    get: {
      responses: {
          "200": CodeHealthView;
          "304": undefined;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": undefined;
          "503": undefined;
        };
    };
  };
  "/v1/views/repositories": {
    get: {
      responses: {
          "200": RepositoriesView;
          "304": undefined;
          "401": Error;
          "403": Error;
          "404": undefined;
        };
    };
  };
  "/v1/views/now": {
    get: {
      responses: {
          "200": NowView;
          "304": undefined;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": undefined;
        };
    };
  };
  "/v1/views/instances": {
    get: {
      responses: {
          "200": InstancesView;
          "304": undefined;
          "401": Error;
          "403": Error;
          "404": undefined;
        };
    };
  };
  "/v1/views/inbox": {
    get: {
      responses: {
          "200": InboxView;
          "304": undefined;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": undefined;
          "409": InboxSnapshotRefusal;
          "503": InboxSnapshotRefusal;
        };
    };
  };
  "/v1/views/feedback": {
    get: {
      responses: {
          "200": FeedbackView;
          "304": undefined;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": undefined;
        };
    };
  };
  "/v1/views/needs-you": {
    get: {
      responses: {
          "200": NeedsYouView;
          "304": undefined;
          "401": Error;
          "403": Error;
          "404": undefined;
        };
    };
  };
  "/v1/views/workstreams": {
    get: {
      responses: {
          "200": WorkstreamsView;
          "304": undefined;
          "401": Error;
          "403": Error;
          "404": undefined;
        };
    };
  };
  "/v1/views/host": {
    get: {
      responses: {
          "200": HostView;
          "304": undefined;
          "401": Error;
          "403": Error;
          "404": undefined;
        };
    };
  };
  "/v1/views/actions": {
    get: {
      responses: {
          "200": ActionsView;
          "304": undefined;
          "401": Error;
          "403": Error;
          "404": undefined;
        };
    };
  };
  "/v1/views/inbox-thread": {
    get: {
      responses: {
          "200": InboxThreadView;
          "304": undefined;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": {
            error: string;
            view?: string;
            reason?: string;
            retryMs?: number;
          };
        };
    };
  };
  "/v1/views/changes": {
    get: {
      responses: {
          "200": ChangesView;
          "304": undefined;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": undefined;
        };
    };
  };
  "/v1/views/inbox-threads": {
    get: {
      responses: {
          "200": InboxThreadsView;
          "304": undefined;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": undefined;
          "409": {
            error: "inbox_snapshot_changed";
            restartRequired: true;
            snapshotKey?: string;
            detail?: string;
          };
          "503": undefined;
        };
    };
  };
  "/v1/views/task": {
    get: {
      responses: {
          "200": TaskView;
          "304": undefined;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": TaskViewUnavailable;
          "500": Error;
        };
    };
  };
  "/v1/views/agent": {
    get: {
      responses: {
          "200": AgentView;
          "304": undefined;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": undefined;
        };
    };
  };
  "/v1/views/incidents": {
    get: {
      responses: {
          "200": IncidentsView;
          "304": undefined;
          "401": Error;
          "403": Error;
          "404": undefined;
        };
    };
  };
  "/v1/views/events": {
    get: {
      responses: {
          "200": undefined;
          "401": Error;
          "403": Error;
          "404": undefined;
        };
    };
  };
  "/v1/views/versions": {
    get: {
      responses: {
          "200": ViewVersions;
          "304": undefined;
          "401": Error;
          "403": Error;
        };
    };
  };
  "/v1/views/batch": {
    post: {
      responses: {
          "200": {
            answers: ({
              /** The status the GET would answer (200, 304, 400, 404, 503, 500). */
              status: number;
              etag?: string;
              /** The view body the GET would answer with 200 (its own schema is the view's GET schema). */
              body?: Record<string, never>;
              error?: string;
              detail?: string;
            })[];
          };
          "400": Error;
          "401": Error;
          "403": Error;
        };
    };
  };
  "/v1/recent": {
    get: {
      responses: {
          "200": RecentActivityResult;
          "304": undefined;
          "400": Error;
          "401": Error;
          "403": Error;
        };
    };
  };
  "/v1/daemon-health": {
    get: {
      responses: {
          "200": DaemonHealthSnapshot;
          "304": undefined;
          "401": Error;
          "403": Error;
        };
    };
  };
  "/v1/account-usage": {
    get: {
      responses: {
          "200": AccountUsageSnapshot;
          "401": Error;
          "403": Error;
        };
    };
  };
  "/v1/provider-routing": {
    get: {
      responses: {
          "200": ProviderRoutingStatus;
          "401": Error;
          "403": Error;
        };
    };
  };
  "/v1/control/status": {
    get: {
      responses: {
          "200": FleetControlStatus;
          "401": Error;
          "403": Error;
        };
    };
  };
  "/v1/task": {
    get: {
      responses: {
          "200": TaskCardResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
        };
    };
  };
  "/v1/plan/view": {
    get: {
      responses: {
          "200": PlanViewResult;
          "400": Error;
          "401": Error;
          "403": Error;
        };
    };
  };
  "/v1/onboarding/readiness": {
    get: {
      responses: {
          "200": OnboardingReadinessReport;
          "400": Error;
          "401": Error;
          "403": Error;
        };
    };
  };
  "/v1/peek": {
    get: {
      responses: {
          "200": PeekResult;
          "400": Error;
          "401": Error;
          "403": Error;
        };
    };
  };
  "/v1/replay": {
    get: {
      responses: {
          "200": undefined;
          "400": Error;
          "401": Error;
          "403": Error;
        };
    };
  };
  "/v1/self-measurement": {
    get: {
      responses: {
          "200": (SelfMeasurementRows) | (SelfMeasurementUnreadable) | (SelfMeasurementDetail);
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
        };
    };
  };
  "/v1/gardeners": {
    get: {
      responses: {
          "200": GardenersResult;
          "401": Error;
          "403": Error;
          "503": GardenersUnavailable;
        };
    };
  };
  "/v1/incidents": {
    get: {
      responses: {
          "200": IncidentsResult;
          "401": Error;
          "403": Error;
          "503": IncidentsUnavailable;
        };
    };
  };
  "/v1/incidents/events": {
    post: {
      responses: {
          "200": IncidentEventResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "413": IncidentIngestBodyTooLarge;
          "422": IncidentEventRefused;
        };
    };
  };
  "/v1/console/telemetry": {
    post: {
      responses: {
          "200": ConsoleTelemetryResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "413": IncidentIngestBodyTooLarge;
        };
    };
  };
  "/v1/escalation/thread": {
    get: {
      responses: {
          "200": EscalationConversationRead;
          "400": EscalationConversationUnavailable;
          "401": Error;
          "403": Error;
          "404": EscalationConversationUnavailable;
          "422": EscalationConversationUnavailable;
          "503": EscalationConversationUnavailable;
        };
    };
  };
  "/v1/escalation/threads": {
    get: {
      responses: {
          "200": EscalationConversationIndex;
          "400": EscalationConversationIndexUnavailable;
          "401": Error;
          "403": Error;
          "409": EscalationConversationIndexUnavailable;
          "503": EscalationConversationIndexUnavailable;
        };
    };
  };
  "/v1/escalation/reply": {
    post: {
      responses: {
          "200": EscalationReplyResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "409": Error;
          "503": Error;
        };
    };
  };
  "/v1/escalation/confirm": {
    get: {
      responses: {
          "200": undefined;
          "403": undefined;
          "410": undefined;
          "503": EscalationLinkRefusal;
        };
    };
  };
  "/v1/escalation/answer": {
    post: {
      responses: {
          "200": EscalationLinkAnswerResult;
          "400": EscalationLinkRefusal;
          "403": EscalationLinkRefusal;
          "410": EscalationLinkRefusal;
          "503": EscalationLinkRefusal;
        };
    };
  };
  "/v1/inbox": {
    get: {
      responses: {
          "200": unknown;
          "304": undefined;
          "400": Error;
          "401": Error;
          "403": Error;
          "409": InboxSnapshotRefusal;
          "503": InboxRefusal;
        };
    };
  };
  "/v1/inbox/digests": {
    get: {
      responses: {
          "200": InboxDigestsResult;
          "401": Error;
          "403": Error;
        };
    };
  };
  "/v1/inbox/threads": {
    get: {
      responses: {
          "200": InboxThreadsResult;
          "400": undefined;
          "401": Error;
          "403": Error;
          "409": undefined;
          "413": undefined;
          "500": InboxRefusal;
          "503": InboxRefusal;
        };
    };
  };
  "/v1/inbox/attention-census": {
    get: {
      responses: {
          "200": InboxAttentionCensusResult;
          "401": Error;
          "403": Error;
          "500": InboxRefusal;
          "503": InboxRefusal;
        };
    };
  };
  "/v1/inbox/thread": {
    get: {
      responses: {
          "200": InboxThreadDetail;
          "401": Error;
          "403": Error;
          "404": InboxRefusal;
          "500": InboxRefusal;
          "503": InboxRefusal;
        };
    };
  };
  "/v1/inbox/thread/reply": {
    post: {
      responses: {
          "200": InboxThreadReplyResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": InboxThreadReplyRefusal;
          "409": InboxThreadReplyRefusal;
          "503": InboxThreadReplyRefusal;
        };
    };
  };
  "/v1/inbox/thread/read": {
    post: {
      responses: {
          "200": InboxOkResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": InboxRefusal;
          "409": InboxRefusal;
          "500": InboxRefusal;
        };
    };
  };
  "/v1/inbox/approve": {
    post: {
      responses: {
          "200": InboxProposalStartedResult;
          "400": Error;
          "401": Error;
          "403": HighTierRefusal;
          "404": InboxRefusal;
          "409": InboxRefusal;
        };
    };
  };
  "/v1/i/{instance}/inbox": {
    get: {
      responses: {
          "200": ((InboxResult) & ({
            repository: string;
            instance: string;
            contract: "read-write" | "read-only";
          })) | ((InboxSectionResult) & ({
            repository: string;
            instance: string;
            contract: "read-write" | "read-only";
          }));
          "400": undefined;
          "401": Error;
          "403": Error;
          "409": undefined;
          "502": undefined;
          "503": undefined;
        };
    };
  };
  "/v1/i/{instance}/inbox/threads": {
    get: {
      responses: {
          "200": InstanceInboxThreadsResult;
          "400": undefined;
          "401": Error;
          "403": Error;
          "409": undefined;
          "413": undefined;
          "500": undefined;
          "502": undefined;
          "503": undefined;
        };
    };
  };
  "/v1/i/{instance}/inbox/thread": {
    get: {
      responses: {
          "200": InstanceInboxThreadDetail;
          "401": Error;
          "403": Error;
          "404": undefined;
          "409": undefined;
          "502": undefined;
          "503": undefined;
        };
    };
  };
  "/v1/i/{instance}/inbox/thread/reply": {
    post: {
      responses: {
          "200": InstanceInboxThreadReplyResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "409": undefined;
          "503": undefined;
        };
    };
  };
  "/v1/i/{instance}/inbox/thread/read": {
    post: {
      responses: {
          "200": InstanceInboxThreadReadResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "409": undefined;
          "503": undefined;
        };
    };
  };
  "/v1/i/{instance}/inbox/attention-census": {
    get: {
      responses: {
          "200": (InboxAttentionCensusResult) & ({
            repository: string;
            instance: string;
            contract: "read-write" | "read-only";
          });
          "409": undefined;
          "503": undefined;
        };
    };
  };
  "/v1/i/{instance}/inbox/proposal": {
    get: {
      responses: {
          "200": InstanceInboxProposal;
          "404": undefined;
          "409": undefined;
          "503": undefined;
        };
    };
  };
  "/v1/i/{instance}/inbox/retirement-restore": {
    post: {
      responses: {
          "200": InboxRetirementRestoreResult;
          "400": undefined;
          "403": undefined;
          "409": undefined;
          "503": undefined;
        };
    };
  };
  "/v1/i/{instance}/inbox/why-me-correction": {
    post: {
      responses: {
          "200": InboxWhyMeCorrectionResult;
          "400": undefined;
          "403": undefined;
          "404": undefined;
          "409": undefined;
          "503": undefined;
        };
    };
  };
  "/v1/i/{instance}/inbox/reframe": {
    post: {
      responses: {
          "200": InstanceInboxReframeResult;
          "400": undefined;
          "404": undefined;
          "409": undefined;
          "503": undefined;
        };
    };
  };
  "/v1/inbox/reframe": {
    post: {
      responses: {
          "200": InboxProposalStartedResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": InboxRefusal;
        };
    };
  };
  "/v1/inbox/keep": {
    post: {
      responses: {
          "200": InboxKeepResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": InboxRefusal;
          "409": InboxRefusal;
        };
    };
  };
  "/v1/inbox/archive": {
    post: {
      responses: {
          "200": InboxArchiveResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": InboxRefusal;
        };
    };
  };
  "/v1/inbox/snooze": {
    post: {
      responses: {
          "200": InboxSnoozeResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": InboxRefusal;
        };
    };
  };
  "/v1/inbox/decline": {
    post: {
      responses: {
          "200": InboxDeclineResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": InboxRefusal;
          "409": InboxRefusal;
        };
    };
  };
  "/v1/inbox/restore": {
    post: {
      responses: {
          "200": InboxRestoreResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": InboxRefusal;
          "409": InboxRefusal;
        };
    };
  };
  "/v1/confirm": {
    post: {
      responses: {
          "200": ConfirmNonceResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
        };
    };
  };
  "/v1/deployment/request": {
    post: {
      responses: {
          "202": {
            ok: boolean;
            requested: DeploymentTarget;
            expiresAt: string;
          };
          "400": Error;
          "401": Error;
          "403": HighTierRefusal;
          "409": ({
            error: "deployment_not_ready";
            state: "current" | "build_pending" | "ready" | "deploying" | "succeeded" | "failed" | "unknown";
            reason: string | null;
          }) | ({
            error: "deployment_request_pending";
          });
          "413": {
            error: "request_body_too_large";
            max_bytes: 512;
          };
          "503": {
            error: string;
            reason: string;
          };
        };
    };
  };
  "/v1/new-path-approval/preview": {
    post: {
      responses: {
          "200": NewPathApprovalPreview;
          "400": Error;
          "401": Error;
          "403": Error;
          "409": NewPathApprovalRefusal;
        };
    };
  };
  "/v1/new-path-approval/confirm": {
    post: {
      responses: {
          "200": undefined;
          "400": Error;
          "401": Error;
          "403": HighTierRefusal;
          "409": NewPathApprovalRefusal;
          "503": undefined;
        };
    };
  };
  "/v1/new-path-approval/resolve": {
    post: {
      responses: {
          "200": NewPathApprovalFacts;
          "400": Error;
          "401": Error;
          "404": undefined;
          "410": undefined;
          "503": undefined;
        };
    };
  };
  "/v1/new-path-approval/revoke": {
    post: {
      responses: {
          "200": undefined;
          "400": Error;
          "401": Error;
          "403": HighTierRefusal;
          "404": undefined;
          "503": undefined;
        };
    };
  };
  "/v1/drain/feedback": {
    post: {
      responses: {
          "200": DrainFeedbackResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
        };
    };
  };
  "/v1/drain/kick": {
    post: {
      responses: {
          "200": KickResult;
          "400": Error;
          "401": Error;
          "403": HighTierRefusal;
          "404": Error;
        };
    };
  };
  "/v1/drain/preview": {
    get: {
      responses: {
          "200": DrainPreviewResult;
          "400": Error;
          "401": Error;
          "403": Error;
        };
    };
  };
  "/v1/drain/run": {
    post: {
      responses: {
          "200": DrainNowResult;
          "401": Error;
          "403": HighTierRefusal;
          "404": Error;
        };
    };
  };
  "/v1/feedback/preview": {
    post: {
      responses: {
          "200": FeedbackPreviewResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
          "503": Error;
        };
    };
  };
  "/v1/hooks/github": {
    post: {
      responses: {
          "202": GithubWebhookReceipt;
          "400": GithubWebhookRefusal;
          "401": GithubWebhookRefusal;
          "403": GithubWebhookRefusal;
          "413": GithubWebhookRefusal;
          "503": GithubWebhookRefusal;
        };
    };
  };
  "/v1/merge-hold": {
    post: {
      responses: {
          "200": MergeHoldResult;
          "400": Error;
          "401": Error;
          "403": MergeHoldRefusal;
          "404": Error;
        };
    };
  };
  "/v1/operator-notes": {
    get: {
      responses: {
          "200": OperatorNotesResult;
          "400": Error;
          "401": Error;
          "403": Error;
        };
    };
  };
  "/v1/operator-notes/add": {
    post: {
      responses: {
          "200": AddOperatorNoteResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
          "500": OperatorNoteWriteFailure;
        };
    };
  };
  "/v1/judge-labels": {
    post: {
      responses: {
          "200": RecordJudgeLabelResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "500": JudgeLabelWriteFailure;
        };
    };
  };
  "/v1/policy/daily-cost-ceiling": {
    post: {
      responses: {
          "200": DailyCostCeilingResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
        };
    };
  };
  "/v1/policy/daily-cost-ceiling/clear": {
    post: {
      responses: {
          "200": DailyCostCeilingResult;
          "401": Error;
          "403": Error;
          "404": Error;
        };
    };
  };
  "/v1/policy/provider-routing": {
    post: {
      responses: {
          "200": ProviderRoutingPolicyWriteResult;
          "400": ProviderRoutingPolicyRefusal;
          "401": Error;
          "403": HighTierRefusal;
          "404": Error;
          "409": ProviderRoutingPolicyRefusal;
        };
    };
  };
  "/v1/policy/provider-routing/clear": {
    post: {
      responses: {
          "200": ProviderRoutingPolicyWriteResult;
          "400": ProviderRoutingPolicyRefusal;
          "401": Error;
          "403": HighTierRefusal;
          "404": Error;
          "409": ProviderRoutingPolicyRefusal;
        };
    };
  };
  "/v1/quiet-hours": {
    post: {
      responses: {
          "200": QuietHoursResult;
          "400": Error;
          "401": Error;
          "403": Error;
          "404": Error;
        };
    };
  };
}

export interface operations {}
