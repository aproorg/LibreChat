const { PrincipalType } = require('librechat-data-provider');
const { createAccessService } = require('@librechat/api');
const { getAppConfig } = require('./app');
const db = require('~/models');

/** v0.8.9 dropped `getUserGroups` (#17113); resolve names from the user's group principals. */
async function getUserGroups(userId) {
  const principals = await db.getUserPrincipals({ userId });
  const groupIds = principals
    .filter((principal) => principal.principalType === PrincipalType.GROUP)
    .map((principal) => principal.principalId);
  // ponytail: one lookup per group, cached per request by the access service; batch if users carry many groups.
  const groups = await Promise.all(groupIds.map((id) => db.findGroupById(id, { name: 1 })));
  return groups.filter(Boolean);
}

const { getAccess, getAccessForUser } = createAccessService({
  getAppConfig,
  getUserGroups,
  getUserEmail: async (userId) => (await db.getUserById(userId, 'email'))?.email,
});

module.exports = { getAccess, getAccessForUser, getUserGroups };
