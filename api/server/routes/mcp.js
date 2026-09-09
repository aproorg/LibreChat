const { Router } = require('express');
const { logger, getTenantId } = require('@librechat/data-schemas');
const {
  CacheKeys,
  Permissions,
  PermissionBits,
  PermissionTypes,
} = require('librechat-data-provider');
const {
  createMCPReinitializeHandler,
  createMCPOAuthInitiateHandler,
  createMCPOAuthCallbackHandler,
  createMCPOAuthBindHandler,
  getSafeErrorMetadata,
  createSafeUser,
  MCPOAuthHandler,
  MCPTokenStorage,
  setOAuthSession,
  getSavedUserVars,
  getUserMCPAuthMap,
  claimMCPOAuthCallback,
  generateCheckAccess,
  parseElicitationFlowId,
  mcpConfig: mcpSettings,
  getServerCustomUserVars,
  getMCPUnavailableStatus,
  requiresEphemeralUserConnection,
  readMCPRecoveryGenerationAround,
  prepareMCPAuthorizationMutation,
  persistMCPAuthorizationTransaction,
  resolveMCPOAuthTarget,
  canAccessMCPOAuthFlow,
} = require('@librechat/api');
const {
  createMCPServerController,
  updateMCPServerController,
  deleteMCPServerController,
  getMCPServersList,
  getMCPServerById,
  getMCPTools,
} = require('~/server/controllers/mcp');
const {
  readMCPResource,
  listMCPResources,
  listMCPResourceTemplates,
  appToolCall,
  validateMCPApp,
  serveMCPSandbox,
  requireMCPAppsEnabled,
} = require('~/server/controllers/mcpApps');
const mcpAppAdmissionLimiter = require('~/server/middleware/limiters/mcpAppAdmissionLimiter');
const mcpAppToolCallLimiter = require('~/server/middleware/limiters/mcpAppToolCallLimiter');
const mcpAppResourceLimiter = require('~/server/middleware/limiters/mcpAppResourceLimiter');
const {
  getOAuthReconnectionManager,
  getMCPServersRegistry,
  getFlowStateManager,
  getMCPManager,
} = require('~/config');
const {
  getServerConnectionStatus,
  resolveAllMcpConfigs,
  resolveConfigServers,
  getMCPSetupData,
  getElicitationFlowContext,
  resolveElicitationFlow,
} = require('~/server/services/MCP');
const {
  requireJwtAuth,
  configMiddleware,
  canAccessMCPServerResource,
  requireTermsAcceptanceOnRead,
} = require('~/server/middleware');
const { maybeUninstallOAuthMCP } = require('~/server/services/MCP/oauthCleanup');
const {
  invalidateCachedTools,
  getAppConfig,
  getMCPToolsCacheGeneration,
} = require('~/server/services/Config');
const { updateMCPServerTools } = require('~/server/services/Config/mcp');
const { reinitMCPServer } = require('~/server/services/Tools/mcp');
const {
  clearMCPAuthorizationFenceRetry,
  persistMCPAuthorizationFenceRetry,
} = require('~/server/services/MCPAuthorizationFenceRetry');
const { createOpenIDSessionTokenProvider } = require('~/server/services/OpenIDSessionRefresh');
const { getLogStores } = require('~/cache');
const db = require('~/models');

const router = Router();

const getOAuthFlowId = (userId, serverName) =>
  MCPOAuthHandler.generateFlowId(userId, serverName, getTenantId());

const getFlowManager = () => getFlowStateManager(getLogStores(CacheKeys.FLOWS));

const canAccessOAuthFlow = (flowId, userId) => canAccessMCPOAuthFlow(flowId, userId, getTenantId());

/** What `resolveMCPOAuthTarget` reads: the principal's resolved servers and its config. */
const getOAuthTargetDeps = () => ({
  getAppConfig,
  getServerConfigs: (principal) => resolveAllMcpConfigs(principal.userId, principal),
  registry: getMCPServersRegistry(),
});

/**
 * Elicitation flow IDs embed the requesting userId directly (unlike OAuth flow
 * IDs, which are one-per-server; elicitation flows are one-per-tool-invocation
 * — see `generateElicitationFlowId` in `@librechat/api`). This enforces the
 * same per-user ownership OAuth flow routes do, so one user can't complete or
 * observe another user's pending elicitation via a guessed/observed flowId.
 */
const canAccessElicitationFlow = (flowId, userId) => {
  const parsed = parseElicitationFlowId(flowId);
  if (!parsed) {
    return false;
  }
  if (parsed.tenantId && parsed.tenantId !== getTenantId()) {
    return false;
  }
  return parsed.userId === userId;
};

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Validates the restricted `format` keyword on a string property (spec
 * 2025-11-25: email, uri, date, date-time — the subset the client renders as a
 * specialized input). Returns an error message on violation, or `null`.
 * @param {string} key
 * @param {string} value
 * @param {string} format
 * @returns {string | null}
 */
const validateElicitationFormat = (key, value, format) => {
  if (format === 'email') {
    return EMAIL_PATTERN.test(value) ? null : `Field '${key}' must be a valid email address`;
  }
  if (format === 'uri') {
    try {
      new URL(value);
      return null;
    } catch {
      return `Field '${key}' must be a valid URI`;
    }
  }
  if (format === 'date' || format === 'date-time') {
    return Number.isNaN(Date.parse(value)) ? `Field '${key}' must be a valid ${format}` : null;
  }
  return null;
};

/**
 * Resolves the permitted member values for an array-type (multi-select)
 * property's `items` schema, supporting both shapes the client renders:
 * `items.enum` (bare values) and `items.anyOf: [{ const }]` (labeled options).
 * Returns `null` when `items` carries neither, i.e. any array is permitted.
 * @param {unknown} items
 * @returns {unknown[] | null}
 */
const getArrayItemMembers = (items) => {
  if (!items || typeof items !== 'object') {
    return null;
  }
  if (Array.isArray(items.enum)) {
    return items.enum;
  }
  if (Array.isArray(items.anyOf)) {
    return items.anyOf.map((option) => option?.const);
  }
  return null;
};

/**
 * Validates a single submitted elicitation field value against its property
 * schema (the MCP form-mode elicitation subset of JSON Schema). Returns an error
 * message on the first violation, or `null` when the value conforms.
 *
 * Beyond the base `Agents.ElicitationPropertySchema` type, this also validates
 * the extended subset the client renders: `pattern`, `format`, `oneOf`
 * (single-select from a labeled const list), and `array`/`items`/`minItems`/
 * `maxItems` (multi-select). `enumNames` is display-only labeling for `enum`
 * and is intentionally never validated.
 * @param {string} key
 * @param {unknown} value
 * @param {import('librechat-data-provider').Agents.ElicitationPropertySchema} property
 * @returns {string | null}
 */
const validateElicitationField = (key, value, property) => {
  const {
    type,
    enum: enumValues,
    minimum,
    maximum,
    minLength,
    maxLength,
    pattern,
    format,
    oneOf,
    items,
    minItems,
    maxItems,
  } = property ?? {};

  if (Array.isArray(oneOf) && oneOf.length > 0) {
    const allowedConsts = oneOf.map((option) => option?.const);
    if (!allowedConsts.includes(value)) {
      return `Field '${key}' must be one of the allowed options`;
    }
    return null;
  }

  if (type === 'array') {
    if (!Array.isArray(value)) {
      return `Field '${key}' must be an array`;
    }
    if (typeof minItems === 'number' && value.length < minItems) {
      return `Field '${key}' must have at least ${minItems} item(s)`;
    }
    if (typeof maxItems === 'number' && value.length > maxItems) {
      return `Field '${key}' must have at most ${maxItems} item(s)`;
    }
    const allowedMembers = getArrayItemMembers(items);
    if (allowedMembers && value.some((element) => !allowedMembers.includes(element))) {
      return `Field '${key}' contains an invalid selection`;
    }
    return null;
  }

  if (type === 'string') {
    if (typeof value !== 'string') {
      return `Field '${key}' must be a string`;
    }
    if (typeof minLength === 'number' && value.length < minLength) {
      return `Field '${key}' must be at least ${minLength} characters`;
    }
    if (typeof maxLength === 'number' && value.length > maxLength) {
      return `Field '${key}' must be at most ${maxLength} characters`;
    }
    if (typeof pattern === 'string') {
      let regex;
      try {
        regex = new RegExp(pattern);
      } catch {
        return `Field '${key}' has an invalid pattern`;
      }
      if (!regex.test(value)) {
        return `Field '${key}' does not match the required pattern`;
      }
    }
    if (typeof format === 'string') {
      const formatError = validateElicitationFormat(key, value, format);
      if (formatError) {
        return formatError;
      }
    }
  } else if (type === 'number' || type === 'integer') {
    if (typeof value !== 'number' || Number.isNaN(value)) {
      return `Field '${key}' must be a number`;
    }
    if (type === 'integer' && !Number.isInteger(value)) {
      return `Field '${key}' must be an integer`;
    }
    if (typeof minimum === 'number' && value < minimum) {
      return `Field '${key}' must be >= ${minimum}`;
    }
    if (typeof maximum === 'number' && value > maximum) {
      return `Field '${key}' must be <= ${maximum}`;
    }
  } else if (type === 'boolean' && typeof value !== 'boolean') {
    return `Field '${key}' must be a boolean`;
  }

  if (Array.isArray(enumValues) && enumValues.length > 0 && !enumValues.includes(value)) {
    return `Field '${key}' must be one of: ${enumValues.join(', ')}`;
  }

  return null;
};

/**
 * Server-side guard for the elicitation completion route. The client validates
 * form submissions in the UI, but that check is trivially bypassed by calling
 * the API directly, so `content` is re-validated here against the flow's stored
 * `requestedSchema` before it is forwarded to the MCP server. Rejects unknown
 * keys and enforces per-field type/enum/range constraints; required-field
 * presence is only enforced for a submitting `accept` action (a `decline` /
 * `cancel` legitimately omits values). When the flow carries no schema (URL-mode
 * elicitation, or a schema not threaded into flow metadata) there is nothing to
 * validate against, so the content passes through unchanged.
 * @param {unknown} content
 * @param {import('librechat-data-provider').Agents.ElicitationSchema | undefined} requestedSchema
 * @param {{ enforceRequired: boolean }} options
 * @returns {string | null} An error message on violation, or `null` when valid.
 */
const validateElicitationContent = (content, requestedSchema, { enforceRequired }) => {
  if (!requestedSchema || typeof requestedSchema !== 'object') {
    return null;
  }

  if (content != null && (typeof content !== 'object' || Array.isArray(content))) {
    return 'content must be an object';
  }

  const properties = requestedSchema.properties ?? {};
  const values = content ?? {};

  for (const key of Object.keys(values)) {
    if (!Object.prototype.hasOwnProperty.call(properties, key)) {
      return `Unknown field: '${key}'`;
    }
  }

  if (enforceRequired && Array.isArray(requestedSchema.required)) {
    for (const key of requestedSchema.required) {
      if (values[key] === undefined || values[key] === null) {
        return `Missing required field: '${key}'`;
      }
    }
  }

  for (const [key, property] of Object.entries(properties)) {
    if (values[key] === undefined || values[key] === null) {
      continue;
    }
    const error = validateElicitationField(key, values[key], property);
    if (error) {
      return error;
    }
  }

  return null;
};

const checkMCPUsePermissions = generateCheckAccess({
  permissionType: PermissionTypes.MCP_SERVERS,
  permissions: [Permissions.USE],
  getRoleByName: db.getRoleByName,
});

const checkMCPCreate = generateCheckAccess({
  permissionType: PermissionTypes.MCP_SERVERS,
  permissions: [Permissions.USE, Permissions.CREATE],
  getRoleByName: db.getRoleByName,
});

/**
 * Get all MCP tools available to the user
 * Returns only MCP tools, completely decoupled from regular LibreChat tools
 */
router.get('/tools', requireJwtAuth, configMiddleware, checkMCPUsePermissions, async (req, res) => {
  return getMCPTools(req, res);
});

/** The terms gate lets reads through, but this starts an OAuth flow, so it checks for itself. */
const initiateOAuthMiddleware = [requireJwtAuth, requireTermsAcceptanceOnRead, setOAuthSession];

/**
 * Initiate OAuth flow
 * This endpoint is called when the user clicks the auth link in the UI
 */
router.get(
  '/:serverName/oauth/initiate',
  initiateOAuthMiddleware,
  createMCPOAuthInitiateHandler({
    getOAuthFlowId,
    getFlowManager,
    getOAuthTargetDeps,
    oauth: MCPOAuthHandler,
  }),
);

router.get(
  '/:serverName/oauth/callback',
  createMCPOAuthCallbackHandler({
    getFlowManager,
    oauth: MCPOAuthHandler,
    claimCallback: claimMCPOAuthCallback,
    completeAuthorization: async ({
      serverName,
      flowId,
      flowState,
      flowManager,
      completeOAuthFlow,
    }) => {
      const resolveTarget = () =>
        resolveMCPOAuthTarget(
          { serverName, flow: flowState, principal: { userId: flowState.userId } },
          getOAuthTargetDeps(),
        );
      const isServerActive = async () => (await resolveTarget()).ok;
      const target = await resolveTarget();
      if (!target.ok) {
        throw new Error(
          `MCP server ${serverName} is not available to this OAuth flow (${target.error.code})`,
        );
      }
      const { oauthHeaders, proxy, recoveryPolicy } = target.value;
      const rollbackStoredTokens = async (storedTokens) => {
        const storedMetadata = MCPOAuthHandler.buildStoredClientMetadata(
          flowState.metadata,
          flowState.resourceMetadata,
          flowState.serverUrl,
          flowState.clientSource,
        );
        const revocationMetadata = {
          serverUrl: flowState.serverUrl,
          clientId: flowState.clientInfo?.client_id ?? '',
          clientSecret: flowState.clientInfo?.client_secret ?? '',
          clientSource: flowState.clientSource,
          tokenEndpoint: storedMetadata?.token_endpoint,
          configuredTokenEndpoint: target.value.config.oauth?.token_url,
          configuredRevocationEndpoint: target.value.config.oauth?.revocation_endpoint,
          revocationEndpoint: storedMetadata?.revocation_endpoint,
          revocationEndpointAuthMethodsSupported:
            storedMetadata?.revocation_endpoint_auth_methods_supported,
        };
        for (const [tokenType, token] of [
          ['access', storedTokens.access_token],
          ['refresh', storedTokens.refresh_token],
        ]) {
          if (!token) {
            continue;
          }
          try {
            await MCPOAuthHandler.revokeOAuthToken(
              serverName,
              token,
              tokenType,
              revocationMetadata,
              oauthHeaders,
              flowState.allowedDomains,
              flowState.allowedAddresses,
              proxy,
            );
          } catch (error) {
            logger.warn(
              `[MCP OAuth] Failed to revoke ${tokenType} token after callback cancellation:`,
              getSafeErrorMetadata(error),
            );
          }
        }
        await MCPTokenStorage.deleteUserTokens({
          userId: flowState.userId,
          serverName,
          deleteToken: async (filter) => {
            await db.deleteTokens({
              ...filter,
              metadataCredentialSetId: storedTokens.credential_set_id,
            });
          },
        });
      };
      const tokens = await completeOAuthFlow(
        oauthHeaders,
        async (exchangedTokens, completePersistedFlow) => {
          if (!flowState?.userId) {
            return exchangedTokens;
          }

          let storedTokens;
          try {
            const tokenFlowId = MCPOAuthHandler.generateTokenFlowId(
              flowState.userId,
              serverName,
              flowState.tenantId,
            );
            storedTokens = await persistMCPAuthorizationTransaction(
              {
                scope: { userId: flowState.userId, serverName },
                flowIds: [tokenFlowId, flowId],
                tokens: exchangedTokens,
                completeAuthorization: completePersistedFlow,
                persistTokens: async (candidateTokens, onStoreCommitted) =>
                  (await MCPTokenStorage.storeTokens({
                    flowManager,
                    persistenceWaitTimeoutMs: flowState.oauthPersistenceWaitTimeout,
                    userId: flowState.userId,
                    serverName,
                    tokens: candidateTokens,
                    createToken: db.createToken,
                    updateToken: db.updateToken,
                    deleteTokens: db.deleteTokens,
                    findToken: db.findToken,
                    clientInfo: flowState.clientInfo,
                    metadata: MCPOAuthHandler.buildStoredClientMetadata(
                      flowState.metadata,
                      flowState.resourceMetadata,
                      flowState.serverUrl,
                      flowState.clientSource,
                    ),
                    onStoreCommitted,
                  })) ?? candidateTokens,
              },
              {
                ensureServerActive: isServerActive,
                inactiveServerError: () =>
                  new Error(`MCP server ${serverName} was deleted during OAuth authorization`),
                invalidateRecoveryGeneration: invalidateCachedTools,
                clearLocalRecovery: (userId, changedServerName) =>
                  getMCPManager()?.clearCatalogRecoveryState?.(userId, changedServerName),
                persistPublicationRetry: persistMCPAuthorizationFenceRetry,
                clearPublicationRetry: clearMCPAuthorizationFenceRetry,
                retryDelaysMs: recoveryPolicy?.authorizationFenceRetryMs,
                attemptTimeoutMs: recoveryPolicy?.authorizationFenceTimeoutMs,
                flowManager,
                onTokenFlowError: (phase, error) =>
                  logger.warn(
                    phase === 'prepare'
                      ? '[MCP OAuth] Failed to clear cached token flow state'
                      : '[MCP OAuth] Failed to wake a pending token flow',
                    getSafeErrorMetadata(error),
                  ),
              },
            );
            logger.debug('[MCP OAuth] Stored OAuth tokens before completing callback flow', {
              serverName,
              userId: flowState.userId,
            });
          } catch (error) {
            logger.error(
              '[MCP OAuth] Failed to store OAuth tokens before flow completion',
              getSafeErrorMetadata(error),
            );
            throw error;
          }

          return storedTokens;
        },
        rollbackStoredTokens,
        proxy,
      );
      logger.info('[MCP OAuth] OAuth flow completed, tokens received in callback route');

      try {
        if (flowState.userId !== 'system') {
          const user = { id: flowState.userId };

          /** Merged config (incl. Config-tier overlays) so the reconnection and
           *  the cache gate both see request-scoped servers the base registry
           *  lookup misses */
          let serverConfig;
          try {
            const allConfigs = await resolveAllMcpConfigs(flowState.userId);
            serverConfig = allConfigs?.[serverName];
          } catch (error) {
            logger.warn(
              `[MCP OAuth] Could not resolve server config for ${serverName} before reconnecting:`,
              getSafeErrorMetadata(error),
            );
          }

          const requestScoped = serverConfig
            ? requiresEphemeralUserConnection(serverConfig)
            : false;
          if (requestScoped) {
            logger.info(
              `[MCP OAuth] Deferring post-OAuth connection for request-scoped server ${serverName} until its first chat use`,
            );
            getOAuthReconnectionManager().clearReconnection(flowState.userId, serverName);
          } else {
            const mcpManager = getMCPManager(flowState.userId);
            logger.debug(`[MCP OAuth] Attempting to reconnect ${serverName} with new OAuth tokens`);

            /**
             * Without this, getUserConnection resolves `headers`/`oauth_headers`
             * customUserVars templates (e.g. `{{MY_VAR}}`) with no substitution
             * data, so the literal placeholder is sent on this first post-callback
             * connection attempt even though the user's value is already saved -
             * surfaces upstream as a generic auth rejection from the MCP server.
             * The other reconnect path (oauth/reinitialize route below) already
             * resolves this the same way; this one was missing it.
             */
            let userMCPAuthMap;
            if (serverConfig?.customUserVars && typeof serverConfig.customUserVars === 'object') {
              try {
                userMCPAuthMap = await getUserMCPAuthMap({
                  userId: flowState.userId,
                  servers: [serverName],
                  findPluginAuthsByKeys: db.findPluginAuthsByKeys,
                });
              } catch (error) {
                logger.warn(
                  `[MCP OAuth] Could not resolve customUserVars for ${serverName} before reconnecting:`,
                  getSafeErrorMetadata(error),
                );
              }
            }
            const customUserVars = getServerCustomUserVars(userMCPAuthMap, serverName);

            const { snapshot, publicationGeneration } = await mcpManager.withUserConnectionLease(
              {
                user,
                serverName,
                flowManager,
                serverConfig,
                customUserVars,
                tokenMethods: {
                  findToken: db.findToken,
                  updateToken: db.updateToken,
                  createToken: db.createToken,
                  deleteTokens: db.deleteTokens,
                },
                onOAuthCredentialsChanging: (scope) =>
                  prepareMCPAuthorizationMutation(scope, {
                    invalidateRecoveryGeneration: invalidateCachedTools,
                    persistPublicationRetry: persistMCPAuthorizationFenceRetry,
                    clearPublicationRetry: clearMCPAuthorizationFenceRetry,
                    clearLocalRecovery: (userId, changedServerName) =>
                      getMCPManager()?.clearCatalogRecoveryState?.(userId, changedServerName),
                    retryDelaysMs: recoveryPolicy?.authorizationFenceRetryMs,
                    attemptTimeoutMs: recoveryPolicy?.authorizationFenceTimeoutMs,
                  }),
              },
              async (userConnection) => {
                logger.info(
                  `[MCP OAuth] Successfully reconnected ${serverName} for user ${flowState.userId}`,
                );

                const oauthReconnectionManager = getOAuthReconnectionManager();
                oauthReconnectionManager.clearReconnection(flowState.userId, serverName);

                const snapshot =
                  typeof userConnection.fetchOrderedToolsSnapshot === 'function'
                    ? await userConnection.fetchOrderedToolsSnapshot()
                    : await userConnection.fetchToolsSnapshot();
                return {
                  snapshot,
                  publicationGeneration: mcpManager.getToolPublicationGeneration?.(userConnection),
                };
              },
            );
            if (snapshot.complete) {
              await updateMCPServerTools({
                userId: flowState.userId,
                serverName,
                tools: snapshot.tools,
                serverConfig,
                publicationGeneration,
              });
            } else {
              logger.warn(
                `[MCP OAuth] Preserving cached tools for ${serverName} because tools/list returned an incomplete snapshot`,
              );
            }
          }
        } else {
          logger.debug(`[MCP OAuth] System-level OAuth completed for ${serverName}`);
        }
      } catch (error) {
        logger.warn(
          `[MCP OAuth] Failed to reconnect ${serverName} after OAuth, but tokens are saved:`,
          getSafeErrorMetadata(error),
        );
      }

      /** ID of the flow that the tool/connection is waiting for */
      const toolFlowId = flowState.metadata?.toolFlowId;
      if (toolFlowId) {
        logger.debug('[MCP OAuth] Completing tool flow', { toolFlowId });
        const completed = await flowManager.completeFlow(toolFlowId, 'mcp_oauth', tokens);
        if (!completed) {
          logger.warn(
            '[MCP OAuth] Tool flow state not found during completion — waiter will time out',
            { toolFlowId },
          );
        }
      }
      return target.value.config;
    },
  }),
);

/**
 * Get OAuth tokens for a completed flow
 * This is primarily for user-level OAuth flows
 */
router.get('/oauth/tokens/:flowId', requireJwtAuth, async (req, res) => {
  try {
    const { flowId } = req.params;
    const user = req.user;

    if (!user?.id) {
      return res.status(401).json({ error: 'User not authenticated' });
    }

    if (!canAccessOAuthFlow(flowId, user.id)) {
      return res.status(403).json({ error: 'Access denied' });
    }

    const flowsCache = getLogStores(CacheKeys.FLOWS);
    const flowManager = getFlowStateManager(flowsCache);

    const flowState = await flowManager.getFlowState(flowId, 'mcp_oauth');
    if (!flowState) {
      return res.status(404).json({ error: 'Flow not found' });
    }

    if (flowState.status !== 'COMPLETED') {
      return res.status(400).json({ error: 'Flow not completed' });
    }

    res.json({ tokens: flowState.result });
  } catch (error) {
    logger.error('[MCP OAuth] Failed to get tokens', getSafeErrorMetadata(error));
    res.status(500).json({ error: 'Failed to get tokens' });
  }
});

/**
 * Set CSRF binding cookie for OAuth flows initiated outside of HTTP request/response
 * (e.g. during chat via SSE). The frontend should call this before opening the OAuth URL
 * so the callback can verify the browser matches the flow initiator.
 */
router.post(
  '/:serverName/oauth/bind',
  requireJwtAuth,
  setOAuthSession,
  createMCPOAuthBindHandler({ getOAuthFlowId, getFlowManager }),
);

/**
 * Check OAuth flow status
 * This endpoint can be used to poll the status of an OAuth flow
 */
router.get('/oauth/status/:flowId', requireJwtAuth, async (req, res) => {
  try {
    const { flowId } = req.params;
    const user = req.user;

    if (!user?.id) {
      return res.status(401).json({ error: 'User not authenticated' });
    }

    if (!canAccessOAuthFlow(flowId, user.id)) {
      return res.status(403).json({ error: 'Access denied' });
    }

    const flowsCache = getLogStores(CacheKeys.FLOWS);
    const flowManager = getFlowStateManager(flowsCache);

    const flowState = await flowManager.getFlowState(flowId, 'mcp_oauth');
    if (!flowState) {
      return res.status(404).json({ error: 'Flow not found' });
    }

    res.json({
      status: flowState.status,
      completed: flowState.status === 'COMPLETED',
      failed: flowState.status === 'FAILED',
      error: flowState.error,
    });
  } catch (error) {
    logger.error('[MCP OAuth] Failed to get flow status', getSafeErrorMetadata(error));
    res.status(500).json({ error: 'Failed to get flow status' });
  }
});

/**
 * Cancel OAuth flow
 * This endpoint cancels a pending OAuth flow
 */
router.post('/oauth/cancel/:serverName', requireJwtAuth, async (req, res) => {
  try {
    const { serverName } = req.params;
    const user = req.user;

    if (!user?.id) {
      return res.status(401).json({ error: 'User not authenticated' });
    }

    logger.info(`[MCP OAuth Cancel] Cancelling OAuth flow for ${serverName} by user ${user.id}`);

    const flowsCache = getLogStores(CacheKeys.FLOWS);
    const flowManager = getFlowStateManager(flowsCache);
    const flowId = getOAuthFlowId(user.id, serverName);
    const flowState = await flowManager.getFlowState(flowId, 'mcp_oauth');

    if (!flowState) {
      logger.debug(`[MCP OAuth Cancel] No active flow found for ${serverName}`);
      return res.json({
        success: true,
        message: 'No active OAuth flow to cancel',
      });
    }

    await MCPOAuthHandler.failFlowAndDeleteStateMapping(
      flowId,
      flowState,
      flowManager,
      'User cancelled OAuth flow',
    );

    logger.info(`[MCP OAuth Cancel] Successfully cancelled OAuth flow for ${serverName}`);

    res.json({
      success: true,
      message: `OAuth flow for ${serverName} cancelled successfully`,
    });
  } catch (error) {
    logger.error('[MCP OAuth Cancel] Failed to cancel OAuth flow', getSafeErrorMetadata(error));
    res.status(500).json({ error: 'Failed to cancel OAuth flow' });
  }
});

function createMCPStatusRuntimeContext(user, mcpConfig, serverNames) {
  const customUserVarServers = serverNames.filter((serverName) => {
    const customUserVars = mcpConfig[serverName]?.customUserVars;
    return (
      customUserVars && typeof customUserVars === 'object' && Object.keys(customUserVars).length > 0
    );
  });
  let userMCPAuthMapPromise;
  let mcpAllowlistsPromise;
  const loadUserMCPAuthMap = () => {
    if (!customUserVarServers.length) {
      return Promise.resolve(undefined);
    }
    userMCPAuthMapPromise ??= getUserMCPAuthMap({
      userId: user.id,
      servers: customUserVarServers,
      findPluginAuthsByKeys: db.findPluginAuthsByKeys,
      throwOnError: true,
    });
    return userMCPAuthMapPromise;
  };
  const loadMCPAllowlists = () => {
    mcpAllowlistsPromise ??= getMCPServersRegistry().resolveAllowlists({
      userId: user.id,
      role: user.role,
    });
    return mcpAllowlistsPromise;
  };
  return { user: createSafeUser(user), loadUserMCPAuthMap, loadMCPAllowlists };
}

/**
 * Submit a response to an MCP elicitation request. Completes a pending
 * elicitation flow so `MCPManager.callTool` can resume:
 * - `action: 'accept' | 'decline' | 'cancel'` — form-mode `elicitation/create`
 *   response (spec 2025-06-18); `content` carries the submitted field values.
 * - `action: 'complete' | 'cancel'` — URL-mode card (either a `mode: 'url'`
 *   `elicitation/create` request, or a -32042 URL-exception retry): `complete`
 *   means "I've authorized — continue", which resumes/retries the tool call.
 */
router.post('/elicitation/:flowId', requireJwtAuth, async (req, res) => {
  try {
    const { flowId } = req.params;
    const { action, content } = req.body ?? {};
    const user = req.user;

    if (!user?.id) {
      return res.status(401).json({ error: 'User not authenticated' });
    }

    if (!action || !['accept', 'decline', 'cancel', 'complete'].includes(action)) {
      return res.status(400).json({ error: 'Invalid action' });
    }

    if (!canAccessElicitationFlow(flowId, user.id)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const flowsCache = getLogStores(CacheKeys.FLOWS);
    const flowManager = getFlowStateManager(flowsCache);

    let flowState = await flowManager.getFlowState(flowId, 'mcp_elicit');
    if (!flowState) {
      // The card can reach the user before the tool call persists its PENDING
      // flow state. Retry once before reporting that the flow is missing.
      await new Promise((resolve) => setTimeout(resolve, 500));
      flowState = await flowManager.getFlowState(flowId, 'mcp_elicit');
    }
    if (!flowState) {
      return res.status(404).json({ error: 'Flow not found' });
    }

    /**
     * Prefer the schema persisted in flow metadata (cross-process robust); fall
     * back to the in-process stream-context registry captured when the card was
     * emitted, so validation still works before that metadata is threaded.
     */
    const requestedSchema =
      flowState.metadata?.requestedSchema ?? getElicitationFlowContext(flowId)?.requestedSchema;
    const validationError = validateElicitationContent(content, requestedSchema, {
      enforceRequired: action === 'accept',
    });
    if (validationError) {
      return res.status(400).json({ error: validationError });
    }

    // Atomic PENDING->COMPLETED: exactly one concurrent submit wins even if both
    // requests read PENDING first.
    const won = await flowManager.completeFlowIfPending(flowId, 'mcp_elicit', { action, content });
    if (!won) {
      // Lost the race, already resolved, or gone entirely — tell the two apart so
      // a genuinely missing flow still reports 404 instead of 409.
      const settledState = await flowManager.getFlowState(flowId, 'mcp_elicit');
      if (!settledState) {
        return res.status(404).json({ error: 'Flow not found' });
      }
      return res.status(409).json({ error: 'Elicitation already resolved' });
    }

    /** Notify the originating stream so a resumed/replayed session renders the
     *  resolved card instead of a stale pending one. */
    await resolveElicitationFlow({
      flowId,
      action,
      content,
      fallbackStreamId: flowState.metadata?.streamId ?? null,
      fallbackStepId: flowState.metadata?.stepId,
    });

    return res.json({ ok: true });
  } catch (error) {
    logger.error('[MCP Elicitation] Failed to complete elicitation flow', error);
    return res.status(500).json({ error: 'Failed to complete elicitation flow' });
  }
});

/**
 * Reinitialize MCP server
 * This endpoint allows reinitializing a specific MCP server
 */
router.post(
  '/:serverName/reinitialize',
  requireJwtAuth,
  configMiddleware,
  checkMCPUsePermissions,
  setOAuthSession,
  createMCPReinitializeHandler({
    oauthHandlingTimeout: mcpSettings.OAUTH_HANDLING_TIMEOUT,
    getOAuthFlowId: (userId, serverName) =>
      MCPOAuthHandler.generateFlowId(userId, serverName, getTenantId()),
    getMCPManager,
    getMCPServersRegistry,
    resolveConfigServers,
    invalidateCachedTools,
    db,
    getTenantId,
    createOpenIDSessionTokenProvider,
    reinitMCPServer,
  }),
);

/**
 * Get connection status for all MCP servers
 * This endpoint returns all app level and user-scoped connection statuses from MCPManager without disconnecting idle connections
 */
router.get('/connection/status', requireJwtAuth, configMiddleware, async (req, res) => {
  try {
    const user = req.user;

    if (!user?.id) {
      return res.status(401).json({ error: 'User not authenticated' });
    }

    const { mcpConfig, appConnections, userConnections, oauthServers } = await getMCPSetupData(
      user.id,
      {
        role: user.role,
        idOnTheSource: user.idOnTheSource,
        tenantId: getTenantId(),
        appConfig: req.config,
      },
    );
    const runtimeContext = createMCPStatusRuntimeContext(user, mcpConfig, Object.keys(mcpConfig));
    const connectionStatus = Object.fromEntries(
      await Promise.all(
        Object.entries(mcpConfig).map(async ([serverName, config]) => {
          try {
            const { value: status, generation: authorizationGeneration } =
              await readMCPRecoveryGenerationAround(
                { userId: user.id, serverName },
                getMCPToolsCacheGeneration,
                () =>
                  getServerConnectionStatus(
                    user.id,
                    serverName,
                    config,
                    appConnections,
                    userConnections,
                    oauthServers,
                    runtimeContext,
                  ),
                {
                  timeoutMs: req.config?.mcpSettings?.catalogRecovery?.generationReadTimeoutMs,
                },
              );
            return [serverName, { ...status, authorizationGeneration }];
          } catch (error) {
            const message = `Failed to get status for server "${serverName}"`;
            logger.error(`[MCP Connection Status] ${message},`, error);
            return [serverName, getMCPUnavailableStatus(config, oauthServers.has(serverName))];
          }
        }),
      ),
    );

    res.json({
      success: true,
      connectionStatus,
      oauthTimeout: mcpSettings.OAUTH_HANDLING_TIMEOUT,
    });
  } catch (error) {
    logger.error('[MCP Connection Status] Failed to get connection status', error);
    res.status(500).json({ error: 'Failed to get connection status' });
  }
});

/**
 * Get connection status for a single MCP server
 * This endpoint returns the connection status for a specific server for a given user
 */
router.get('/connection/status/:serverName', requireJwtAuth, configMiddleware, async (req, res) => {
  try {
    const user = req.user;
    const { serverName } = req.params;

    if (!user?.id) {
      return res.status(401).json({ error: 'User not authenticated' });
    }

    const { mcpConfig, appConnections, userConnections, oauthServers } = await getMCPSetupData(
      user.id,
      {
        role: user.role,
        idOnTheSource: user.idOnTheSource,
        tenantId: getTenantId(),
        appConfig: req.config,
      },
    );

    if (!mcpConfig[serverName]) {
      return res
        .status(404)
        .json({ error: `MCP server '${serverName}' not found in configuration` });
    }

    const runtimeContext = createMCPStatusRuntimeContext(user, mcpConfig, [serverName]);

    const { value: serverStatus, generation: authorizationGeneration } =
      await readMCPRecoveryGenerationAround(
        { userId: user.id, serverName },
        getMCPToolsCacheGeneration,
        () =>
          getServerConnectionStatus(
            user.id,
            serverName,
            mcpConfig[serverName],
            appConnections,
            userConnections,
            oauthServers,
            runtimeContext,
          ),
        {
          timeoutMs: req.config?.mcpSettings?.catalogRecovery?.generationReadTimeoutMs,
        },
      );

    res.json({
      success: true,
      serverName,
      connectionStatus: serverStatus.connectionState,
      connectionStateSource: serverStatus.connectionStateSource,
      requiresOAuth: serverStatus.requiresOAuth,
      requestScoped: serverStatus.requestScoped,
      configurationState: serverStatus.configurationState,
      authorizationState: serverStatus.authorizationState,
      authorizationGeneration,
    });
  } catch (error) {
    logger.error(
      `[MCP Per-Server Status] Failed to get connection status for ${req.params.serverName}`,
      error,
    );
    res.status(500).json({ error: 'Failed to get connection status' });
  }
});

/**
 * What the requesting user has saved for a specific MCP server: a flag per variable, the values
 * of the variables marked `sensitive: false`, and whether a sign-in is stored. Never a secret.
 */
router.get('/:serverName/auth-values', requireJwtAuth, checkMCPUsePermissions, async (req, res) => {
  try {
    const { serverName } = req.params;
    const user = req.user;

    if (!user?.id) {
      return res.status(401).json({ error: 'User not authenticated' });
    }

    const configServers = await resolveConfigServers(req);
    const serverConfig = await getMCPServersRegistry().getServerConfig(
      serverName,
      user.id,
      configServers,
      user.role,
      { idOnTheSource: user.idOnTheSource },
    );
    if (!serverConfig) {
      return res.status(404).json({
        error: `MCP server '${serverName}' not found in configuration`,
      });
    }

    const saved = await getSavedUserVars({
      userId: user.id,
      serverName,
      config: serverConfig,
      findToken: db.findToken,
      findPluginAuthsByKeys: db.findPluginAuthsByKeys,
    });

    res.set('Cache-Control', 'private, no-store');
    res.json({ success: true, serverName, ...saved });
  } catch (error) {
    logger.error(
      `[MCP Auth Value Flags] Failed to check auth value flags for ${req.params.serverName}`,
      error,
    );
    res.status(500).json({ error: 'Failed to check auth value flags' });
  }
});

/**
MCP Server CRUD Routes (User-Managed MCP Servers)
*/

/**
 * Get list of accessible MCP servers
 * @route GET /api/mcp/servers
 * @param {Object} req.query - Query parameters for pagination and search
 * @param {number} [req.query.limit] - Number of results per page
 * @param {string} [req.query.after] - Pagination cursor
 * @param {string} [req.query.search] - Search query for title/description
 * @returns {MCPServerListResponse} 200 - Success response - application/json
 */
router.get('/servers', requireJwtAuth, checkMCPUsePermissions, getMCPServersList);

/**
 * Create a new MCP server
 * @route POST /api/mcp/servers
 * @param {MCPServerCreateParams} req.body - The MCP server creation parameters.
 * @returns {MCPServer} 201 - Success response - application/json
 */
router.post('/servers', requireJwtAuth, checkMCPCreate, createMCPServerController);

/**
 * Get single MCP server by ID
 * @route GET /api/mcp/servers/:serverName
 * @param {string} req.params.serverName - MCP server identifier.
 * @returns {MCPServer} 200 - Success response - application/json
 */
router.get(
  '/servers/:serverName',
  requireJwtAuth,
  checkMCPUsePermissions,
  canAccessMCPServerResource({
    requiredPermission: PermissionBits.VIEW,
    resourceIdParam: 'serverName',
  }),
  getMCPServerById,
);

/**
 * Update MCP server
 * @route PATCH /api/mcp/servers/:serverName
 * @param {string} req.params.serverName - MCP server identifier.
 * @param {MCPServerUpdateParams} req.body - The MCP server update parameters.
 * @returns {MCPServer} 200 - Success response - application/json
 */
router.patch(
  '/servers/:serverName',
  requireJwtAuth,
  checkMCPCreate,
  canAccessMCPServerResource({
    requiredPermission: PermissionBits.EDIT,
    resourceIdParam: 'serverName',
  }),
  updateMCPServerController,
);

/**
 * Delete MCP server
 * @route DELETE /api/mcp/servers/:serverName
 * @param {string} req.params.serverName - MCP server identifier.
 * @returns {Object} 200 - Success response - application/json
 */
router.delete(
  '/servers/:serverName',
  requireJwtAuth,
  checkMCPCreate,
  canAccessMCPServerResource({
    requiredPermission: PermissionBits.DELETE,
    resourceIdParam: 'serverName',
  }),
  (req, res) => deleteMCPServerController(req, res, maybeUninstallOAuthMCP),
);

// --- MCP Apps Support ---

/**
 * Validate that a persisted MCP App still targets its originating server configuration
 * @route POST /api/mcp/app/validate
 */
router.post(
  '/app/validate',
  requireJwtAuth,
  mcpAppAdmissionLimiter,
  checkMCPUsePermissions,
  requireMCPAppsEnabled,
  mcpAppResourceLimiter,
  validateMCPApp,
);

/**
 * Read a UI resource from an MCP server
 * @route POST /api/mcp/resources/read
 */
router.post(
  '/resources/read',
  requireJwtAuth,
  mcpAppAdmissionLimiter,
  checkMCPUsePermissions,
  requireMCPAppsEnabled,
  mcpAppResourceLimiter,
  readMCPResource,
);

/**
 * List resources available on an MCP server
 * @route POST /api/mcp/resources/list
 */
router.post(
  '/resources/list',
  requireJwtAuth,
  mcpAppAdmissionLimiter,
  checkMCPUsePermissions,
  requireMCPAppsEnabled,
  mcpAppResourceLimiter,
  listMCPResources,
);

/**
 * List resource templates available on an MCP server
 * @route POST /api/mcp/resources/templates/list
 */
router.post(
  '/resources/templates/list',
  requireJwtAuth,
  mcpAppAdmissionLimiter,
  checkMCPUsePermissions,
  requireMCPAppsEnabled,
  mcpAppResourceLimiter,
  listMCPResourceTemplates,
);

/**
 * Proxy tool calls from MCP App iframe to MCP server
 * @route POST /api/mcp/app-tool-call
 */
router.post(
  '/app-tool-call',
  requireJwtAuth,
  mcpAppAdmissionLimiter,
  checkMCPUsePermissions,
  requireMCPAppsEnabled,
  mcpAppToolCallLimiter,
  appToolCall,
);

/**
 * Serve the sandbox proxy HTML for MCP Apps
 * @route GET /api/mcp/sandbox
 */
router.get('/sandbox', serveMCPSandbox);
module.exports = router;
