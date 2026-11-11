const express = require('express');
const { createSearchAvailability } = require('@librechat/api');
const requireJwtAuth = require('~/server/middleware/requireJwtAuth');

const router = express.Router();

router.use(requireJwtAuth);

/* Upstream's protected search lane answers when it is mounted; otherwise the search port does,
 * which also covers the Meilisearch backend. */
router.get('/enable', function (req, res, next) {
  return createSearchAvailability(async () => (await req.app.locals.search?.enabled()) ?? false)(
    req,
    res,
    next,
  );
});

router.get('/meta', async function (req, res) {
  res.json((await req.app.locals.search?.meta()) ?? {});
});

module.exports = router;
