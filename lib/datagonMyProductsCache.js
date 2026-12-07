"use strict";
// Shared by all routes mutating products; never import a router to clear its cache.
const myProductsResponseCache = new Map();
const myProductsGapSetCache = new Map();
const myProductsStatsCache = new Map();
function invalidateMyProductsCaches() {
    myProductsResponseCache.clear();
    myProductsGapSetCache.clear();
    myProductsStatsCache.clear();
}
module.exports = { myProductsResponseCache, myProductsGapSetCache, myProductsStatsCache, invalidateMyProductsCaches };
