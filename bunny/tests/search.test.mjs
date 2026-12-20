/**
 * Agent search: GET and QUERY /.well-known/search, origin first.
 */

import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";

import { __test_setFeed } from "../../core/feed.js";
import { handleRequest } from "../src/router.js";
import { PASSTHROUGH } from "../src/lib/origin.js";
import {
  API_URL,
  CHROME_UA,
  ENV,
  FEED,
  GPTBOT_UA,
  ORIGIN_HOST,
  PUBLIC_HOST,
  SITE_KEY,
  VERIFIED_IP,
  bunnyRequest,
  stubNetwork,
} from "./helpers.mjs";

const PATH = "/.well-known/search";

beforeEach(() => __test_setFeed(null));

const reply = (body, type, status = 200) =>
  new Response(body, { status, headers: { "content-type": type } });

/** Stub the origin and the search API; the feed comes from `feed`. */
function network({ origin, api, feed = FEED } = {}) {
  const { calls } = stubNetwork({ feed: () => reply(JSON.stringify(feed), "application/json") });
  const base = globalThis.fetch;
  const searches = [];
  const origins = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.startsWith(`${API_URL}/api/v1/public/agent-search`)) {
      searches.push({ url: new URL(url), init });
      return api ? api() : reply("# hits", "text/markdown");
    }
    if (url.includes(ORIGIN_HOST)) {
      origins.push({ method: input.method, body: await input.clone().text() });
      return origin ? origin() : reply("nope", "text/plain", 404);
    }
    return base(input, init);
  };
  return { calls, searches, origins };
}

const search = (options = {}) =>
  handleRequest(
    bunnyRequest({ path: `${PATH}?q=shoes&host=evil.example`, ...options }),
    ENV,
  );

test("the customer's own 200 non-HTML reply wins", async () => {
  const net = network({ origin: () => reply("# mine", "text/markdown") });
  const response = await search();
  assert.equal(await response.text(), "# mine");
  assert.equal(response.headers.get("x-norg-edge"), null);
  assert.equal(net.searches.length, 0);
});

for (const [name, origin] of [
  ["404", () => reply("no", "text/plain", 404)],
  ["500", () => reply("no", "text/plain", 500)],
  ["HTML catch-all", () => reply("<html></html>", "text/html")],
  ["unreachable origin", () => Promise.reject(new Error("down"))],
]) {
  test(`a miss (${name}) is answered by NORG`, async () => {
    const net = network({ origin });
    const response = await search();
    assert.equal(await response.text(), "# hits");
    assert.equal(response.headers.get("x-norg-edge"), "search");
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    const { url } = net.searches[0];
    assert.equal(url.searchParams.get("q"), "shoes");
    assert.deepEqual(url.searchParams.getAll("host"), [PUBLIC_HOST]);
  });
}

test("the upstream call identifies site and visitor, and nothing else is logged", async () => {
  const net = network();
  await search({ headers: { "user-agent": GPTBOT_UA, cookie: "s=1", authorization: "x" } });
  const headers = net.searches[0].init.headers;
  assert.equal(headers.get("x-norg-site-key"), SITE_KEY);
  assert.equal(headers.get("user-agent"), GPTBOT_UA);
  assert.equal(headers.get("cookie"), null);
  assert.equal(headers.get("authorization"), null);
  const visit = JSON.parse(Buffer.from(headers.get("x-norg-visit"), "base64url"));
  assert.equal(visit.is_ai_bot, true);
  assert.equal(visit.client_ip, VERIFIED_IP);
  assert.ok(!net.calls.some((c) => c.url.includes("/api/v1/edge/events")));
});

test("a person in a browser gets the search too", async () => {
  network();
  const response = await search({ headers: { "user-agent": CHROME_UA } });
  assert.equal(response.headers.get("x-norg-edge"), "search");
});

test("QUERY forwards its body to the origin probe and to NORG", async () => {
  const net = network();
  const request = bunnyRequest({
    path: PATH,
    method: "QUERY",
    headers: { "content-type": "application/json" },
    body: '{"q":"shoes"}',
  });
  const response = await handleRequest(request, ENV);
  assert.equal(response.headers.get("x-norg-edge"), "search");
  assert.deepEqual(net.origins, [{ method: "QUERY", body: '{"q":"shoes"}' }]);
  const { init } = net.searches[0];
  assert.equal(init.method, "QUERY");
  assert.equal(init.headers.get("content-type"), "application/json");
  assert.equal(new TextDecoder().decode(init.body), '{"q":"shoes"}');
  assert.equal(request.bodyUsed, false);
});

test("QUERY to any other path passes through untouched", async () => {
  const net = network();
  const response = await handleRequest(
    bunnyRequest({ path: "/widgets/", method: "QUERY", body: "x" }),
    ENV,
  );
  assert.equal(response, PASSTHROUGH);
  assert.equal(net.calls.length, 0);
});

test("agent_search.enabled=false passes through with no search call", async () => {
  const net = network({ feed: { ...FEED, agent_search: { enabled: false } } });
  assert.equal(await search(), PASSTHROUGH);
  assert.equal(net.searches.length + net.origins.length, 0);
});

test("an unentitled install passes through", async () => {
  stubNetwork({ feed: () => new Response("", { status: 401 }) });
  assert.equal(await search(), PASSTHROUGH);
});

test("the API's status is kept, and an unreachable API is a 503", async () => {
  network({ api: () => reply("slow down", "text/plain", 429) });
  assert.equal((await search()).status, 429);
  network({ api: () => Promise.reject(new Error("down")) });
  const response = await search();
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("x-norg-edge"), "search");
});
