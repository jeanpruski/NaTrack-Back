const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

test("Passenger et LiteSpeed démarrent l’API chargée par require, un simple import reste silencieux", async (t) => {
  const listen = t.mock.method(express.application, "listen", () => {});
  const entry = require.resolve("./app");
  for (const loader of [null, "PhusionPassenger", "LsNode"]) {
    if (loader) global[loader] = {};
    let api;
    try {
      api = require(entry);
      assert.equal(listen.mock.callCount(), loader ? 1 : 0);
    } finally {
      if (loader) delete global[loader];
      delete require.cache[entry];
      listen.mock.resetCalls();
      await api?.pool.end();
    }
  }
});
