const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");
globalThis.DOMParser = new JSDOM("").window.DOMParser;
const P = require("../extension/src/portal.js");

const doc = (name) => P.parseHtml(fs.readFileSync(path.join(__dirname, "fixtures", name), "utf8"));

test("parses permits and picks the active visitor permit", () => {
  const permits = P.parsePermits(doc("applicant-permits.html"));
  assert.strictEqual(permits.length, 3);
  const usable = permits.filter(P.isUsableVisitorPermit);
  assert.strictEqual(usable.length, 1);
  assert.strictEqual(usable[0].id, "x80b66f1c3b5e7742");
  assert.match(usable[0].zoneName, /^P - Hither Green East$/);
});

test("parses bookings and unused vouchers from permit details", () => {
  const d = P.parseDetails(doc("permit-details.html"));
  assert.strictEqual(d.permitId, "x80b66f1c3b5e7742");
  assert.strictEqual(d.applied, "2026-07-11");
  assert.strictEqual(d.zoneName, "P - Hither Green East");
  const active = d.bookings.filter((b) => b.state === "active");
  const expired = d.bookings.filter((b) => b.state === "expired");
  assert.strictEqual(active.length, 3);
  assert.strictEqual(expired.length, 8);
  const b = active[0];
  assert.deepStrictEqual([b.date, b.start, b.mins], ["2026-09-28", 600, 60]);
  assert.match(b.vrn, /^[A-Z0-9]+$/);
  assert.ok(b.id && b.id.startsWith("x"));
  assert.strictEqual(expired.every((x) => !x.cancellable), true);
  assert.strictEqual(active.filter((x) => x.cancellable).length, 2);
  assert.strictEqual(d.unused.length, 9);
  assert.ok(d.unused.every((u) => u.type === "h1" && u.permitVehicleId.startsWith("x")));
});

test("parses favourite vehicles with plates", () => {
  const v = P.parseVehicles(doc("applicant-vehicles.html"));
  assert.strictEqual(v.length, 8);
  assert.ok(v.every((x) => x.favId.startsWith("x") && /^[A-Z0-9]{2,10}$/.test(x.vrn) && x.nick));
});

test("parses the use-voucher form", () => {
  const f = P.parseVisitorForm(doc("visitor-permit-form.html"));
  assert.strictEqual(f.token, "TEST-TOKEN");
  assert.strictEqual(f.permitId, "x80b66f1c3b5e7742");
  assert.deepStrictEqual(f.periods.map((p) => p.type), ["h1"]);
  assert.strictEqual(f.favourites.length, 8);
  assert.strictEqual(f.voucherActivationType, "Account");
  assert.strictEqual(f.carParkRequired, false);
});

test("parses a use-voucher form whose length is fixed", () => {
  const f = P.parseVisitorForm(doc("visitor-permit-form-fixed-period.html"));
  assert.deepStrictEqual(f.periods, [{ id: "x3fb777432fe6d1ba", label: "", type: null, fixed: true }]);
});

test("books a voucher whose length is fixed by the site", async () => {
  const calls = fakeFetch({
    "GET /Permit/VisitorPermit": { body: fs.readFileSync(path.join(__dirname, "fixtures", "visitor-permit-form-fixed-period.html"), "utf8") },
    "POST /Permit/GetNonEnforceableCoverage": { json: { Result: "Success" } },
    "GET /Permit/VerifyDateTimeOfVisitorVoucher": { json: { Message: "" } },
    "POST /Permit/GetVisitorVoucherConfirmation": { body: "<div>CV17FTZ 29/09/2026</div>" },
    "POST /Permit/VisitorPermit": { url: "https://parkingpermits.lewisham.gov.uk/Permit/Details?permitId=1" }
  });
  const r = await P.bookOne({ permitId: "x80b66f1c3b5e7742", voucher: { permitVehicleId: "xd771d26b887ce0ee", type: "h1" }, act: { dk: "2026-09-29", start: 615, type: "h1" }, vehicle: { vrn: "CV17FTZ" }, testMode: false });
  assert.deepStrictEqual(r, { booked: true });
  assert.strictEqual(new URLSearchParams(calls.at(-1).body).get("visitorPermit[VisitorVoucherPeriodId]"), "x3fb777432fe6d1ba");
});

test("a fixed-length voucher is not used for a different length", async () => {
  fakeFetch({ "GET /Permit/VisitorPermit": { body: fs.readFileSync(path.join(__dirname, "fixtures", "visitor-permit-form-fixed-period.html"), "utf8") } });
  await assert.rejects(P.bookOne({ permitId: "p", voucher: { permitVehicleId: "x1", type: "h1" }, act: { dk: "2026-09-29", start: 600, type: "h5" }, vehicle: { vrn: "CV17FTZ" }, testMode: false }), /can't be used/);
});

test("parses the cancel popup", () => {
  const c = P.parseCancelPopup(doc("cancel-popup.html"));
  assert.strictEqual(c.token, "TEST-TOKEN");
  assert.ok(c.id.startsWith("x"));
});

test("reads durations and time stamps", () => {
  assert.strictEqual(P.durationType("1 Hour"), "h1");
  assert.strictEqual(P.durationType("5 Hours (£5.59)"), "h5");
  assert.strictEqual(P.durationType("1 Day"), "day");
  assert.strictEqual(P.durationType("1 Week"), "week");
  assert.deepStrictEqual(P.parseStamp("03.09.2026 11:10"), { dk: "2026-09-03", min: 670 });
  assert.strictEqual(P.ddmmyyyy("2026-09-30"), "30/09/2026");
  assert.strictEqual(P.normVrn("ab12 cde"), "AB12CDE");
});

test("reads voucher prices from the buy page", () => {
  const p = P.parsePrices(doc("voucher-select.html"));
  assert.deepStrictEqual(Object.keys(p).sort(), ["day", "h1", "h5", "week"]);
  assert.deepStrictEqual([p.h1.price, p.h5.price, p.day.price, p.week.price], [2.24, 5.59, 8.69, 37.25]);
  assert.strictEqual(p.h1.periodPriceId, "22465");
  assert.strictEqual(p.h1.book, 1);
});

test("reads a book price per voucher", () => {
  const d = P.parseHtml('<select id="PeriodPriceIdSelected"><option value="">Select...</option><option value="9">Book of 10 x 1 Hour (&#163;22.40)</option></select>');
  assert.deepStrictEqual(P.parsePrices(d).h1, { periodPriceId: "9", label: "Book of 10 x 1 Hour (£22.40)", book: 10, price: 2.24 });
});

function fakeFetch(routes) {
  const calls = [];
  globalThis.fetch = async (p, opt = {}) => {
    const u = new URL(p, "https://parkingpermits.lewisham.gov.uk/"), m = (opt.method || "GET").toUpperCase();
    calls.push({ m, path: u.pathname, body: opt.body || "", headers: opt.headers || {}, mode: opt.mode });
    const r = routes[m + " " + u.pathname];
    if (!r) throw new Error("unexpected " + m + " " + u.pathname);
    const { body = "", json, url = u.href } = typeof r === "function" ? r(u, opt) : r;
    return { ok: true, status: 200, url, text: async () => body, json: async () => json };
  };
  P.GAP_MS = 0;
  return calls;
}

// The live site (Dec 2026) sends fetches in the default cors mode for its permits page to Access denied.
const DENIED = { body: '<h2 class="text-danger">Access denied </h2>', url: "https://parkingpermits.lewisham.gov.uk/Error/AccessDenied" };

test("reads permits with same-origin fetches, which the council's permits page allows", async () => {
  const page = fs.readFileSync(path.join(__dirname, "fixtures", "applicant-permits.html"), "utf8");
  const calls = fakeFetch({ "GET /Home/ApplicantPermits": (u, opt) => (opt.mode === "same-origin" ? { body: page } : DENIED) });
  const permits = await P.loadPermits();
  assert.ok(permits.length > 0);
  assert.deepStrictEqual(permits.map((p) => p.id), P.parsePermits(doc("applicant-permits.html")).map((p) => p.id));
  assert.strictEqual(calls[0].mode, "same-origin");
});

test("says so when the council refuses a page, rather than reading it as empty", async () => {
  fakeFetch({ "GET /Home/ApplicantPermits": DENIED });
  await assert.rejects(P.loadPermits(), (e) => e instanceof P.PortalError && /refused access/.test(e.message));
});

test("cancels with the popup's token", async () => {
  const calls = fakeFetch({
    "GET /Permit/CancelVoucherConfirmationPopup": { body: fs.readFileSync(path.join(__dirname, "fixtures", "cancel-popup.html"), "utf8") },
    "POST /Permit/CancelVisitorVoucher": { url: "https://parkingpermits.lewisham.gov.uk/Permit/Details?permitId=1" }
  });
  await P.cancelBooking("xd771d26b887ce0ee");
  const b = new URLSearchParams(calls[1].body);
  assert.strictEqual(b.get("__RequestVerificationToken"), "TEST-TOKEN");
  assert.ok(b.get("Id").startsWith("x"));
});

test("starting now skips the future-time check and flags activate-now", async () => {
  const form = fs.readFileSync(path.join(__dirname, "fixtures", "visitor-permit-form.html"), "utf8");
  const calls = fakeFetch({
    "GET /Permit/VisitorPermit": { body: form },
    "POST /Permit/GetNonEnforceableCoverage": { json: { Result: "Success" } },
    "POST /Permit/GetVisitorVoucherConfirmation": { body: "<div>AB12CDE</div>" },
    "POST /Permit/VisitorPermit": { url: "https://parkingpermits.lewisham.gov.uk/Permit/Details?permitId=1" }
  });
  const r = await P.bookOne({ permitId: "x80b66f1c3b5e7742", voucher: { permitVehicleId: "x1", type: "h1" }, act: { dk: "2026-09-28", start: 625, type: "h1" }, vehicle: { vrn: "AB12CDE" }, activateNow: true, testMode: false });
  assert.deepStrictEqual(r, { booked: true });
  assert.ok(!calls.some((c) => c.path === "/Permit/VerifyDateTimeOfVisitorVoucher"));
  const b = new URLSearchParams(calls.at(-1).body);
  assert.strictEqual(b.get("visitorPermit[IsActivateNow]"), "true");
  assert.strictEqual(b.get("visitorPermit[VrnNumber]"), "AB12CDE");
  assert.strictEqual(calls.at(-1).headers["X-Requested-With"], "XMLHttpRequest");
});

test("refuses to book when the confirmation shows another plate", async () => {
  fakeFetch({
    "GET /Permit/VisitorPermit": { body: fs.readFileSync(path.join(__dirname, "fixtures", "visitor-permit-form.html"), "utf8") },
    "POST /Permit/GetNonEnforceableCoverage": { json: { Result: "Success" } },
    "GET /Permit/VerifyDateTimeOfVisitorVoucher": { json: { Message: "" } },
    "POST /Permit/GetVisitorVoucherConfirmation": { body: "<div>ZZ99ZZZ 30/09/2026</div>" }
  });
  await assert.rejects(P.bookOne({ permitId: "p", voucher: { permitVehicleId: "x1", type: "h1" }, act: { dk: "2026-09-30", start: 600, type: "h1" }, vehicle: { vrn: "AB12CDE" }, testMode: false }), /different number plate/);
});

test("squash drops script and style blocks from trace replies and collapses whitespace", () => {
  assert.strictEqual(P.squash("<p>a</p>\n  <script>x()</script><style>p{}</style>\n<b>b</b>"), "<p>a</p> <b>b</b>");
  assert.strictEqual(P.squash("<scripts>keep</scripts><stylesheet/>"), "<scripts>keep</scripts><stylesheet/>");
});

test("squash drops end tags with spaces or attributes", () => {
  assert.strictEqual(P.squash("a<script>x()</script >b<STYLE>p{}</style\n>c<script>y()</script foo>d"), "abcd");
});

test("squash leaves no script or style tag behind from nested or unclosed tags", () => {
  for (const s of ["a<scr<script></script>ipt>alert(1)</script>b", "a<sty<style></style>le>p{}</style>b", "a<script src=x>", "a</script>b"]) {
    assert.doesNotMatch(P.squash(s), /<\/?(script|style)\b/i, s);
  }
});

// 5-hour, day and week vouchers, checked against what the live site sent and showed (Oct 2026). The site's bookings
// run from "Valid from" to "Valid to", the last minute covered: a day voucher 24 hours, a week voucher 7 days.
test("reads 5-hour, day and week bookings at their full length, and their unused vouchers", () => {
  const d = P.parseDetails(doc("permit-details-long.html")), active = d.bookings.filter((b) => b.state === "active");
  assert.deepStrictEqual(active.map((b) => [b.date, b.start, b.mins, b.id, b.cancellable]), [
    ["2026-10-26", 600, 300, "x3df3662702abb1e7", true],
    ["2026-10-27", 600, 1440, "x0cbfde12f3cfd89d", true],
    ["2026-11-02", 600, 7 * 1440, "xe585676b2ac60909", true]
  ]);
  const long = d.unused.filter((u) => u.type !== "h1");
  assert.deepStrictEqual(long.map((u) => [u.type, u.label, u.permitVehicleId]), [
    ["h5", "5 Hours", "x3df3662702abb1e7"], ["day", "1 Day", "x0cbfde12f3cfd89d"], ["week", "1 Week", "xe585676b2ac60909"]
  ]);
  assert.strictEqual(d.unused.length, 16);
});

test("reads every voucher length from the booking form, which says \"5 Hour\"", () => {
  const f = P.parseVisitorForm(doc("visitor-permit-form-all.html"));
  assert.deepStrictEqual(f.periods.filter((p) => p.type !== "h1").map((p) => [p.type, p.label, p.id]), [
    ["h5", "5 Hour", "x650b78ed8821b9ed"], ["day", "1 Day", "x44a4f9f3dfca7e00"], ["week", "1 Week", "x530f0ffce15ed6ce"]
  ]);
  assert.strictEqual(f.permitVehicleId, "xf52e2f8771d76625");
});

for (const [type, dk, period, conf] of [["h5", "2026-10-26", "x650b78ed8821b9ed", "5h"], ["day", "2026-10-27", "x44a4f9f3dfca7e00", "day"], ["week", "2026-11-02", "x530f0ffce15ed6ce", "week"]]) {
  test(`books a ${type} voucher with the same requests as the live site`, async () => {
    const date = P.ddmmyyyy(dk), calls = fakeFetch({
      "GET /Permit/VisitorPermit": { body: fs.readFileSync(path.join(__dirname, "fixtures", "visitor-permit-form-all.html"), "utf8") },
      "POST /Permit/GetNonEnforceableCoverage": { json: { Result: "Success" } },
      "GET /Permit/VerifyDateTimeOfVisitorVoucher": { json: { Message: "" } },
      "POST /Permit/GetVisitorVoucherConfirmation": { body: fs.readFileSync(path.join(__dirname, "fixtures", `voucher-confirmation-${conf}.html`), "utf8") },
      "POST /Permit/VisitorPermit": { url: "https://parkingpermits.lewisham.gov.uk/Permit/Details?permitId=1977026" }
    });
    const r = await P.bookOne({ permitId: "x80b66f1c3b5e7742", voucher: { permitVehicleId: "x3df3662702abb1e7", type }, act: { dk, start: 600, type },
      vehicle: { vrn: "TU44VWX", favId: "x01b2acc934a2894c" }, testMode: false });
    assert.deepStrictEqual(r, { booked: true });
    const sent = `PermitId=x80b66f1c3b5e7742&PermitVehicleId=xf52e2f8771d76625&VrnNumber=&Date=${encodeURIComponent(date)}&FromTime=10%3A00&SendEmail=false&FavoriteVehiclesId=x01b2acc934a2894c&SaveVrnAsFavoriteVehicle=false&FavoriteVehicleNickname=&IsActivateNow=false&VisitorVoucherPeriodId=${period}&VoucherActivationType=Account&EnableCarPark=False`;
    assert.deepStrictEqual(calls.map((c) => c.m + " " + c.path), ["GET /Permit/VisitorPermit", "POST /Permit/GetNonEnforceableCoverage", "GET /Permit/VerifyDateTimeOfVisitorVoucher", "POST /Permit/GetVisitorVoucherConfirmation", "POST /Permit/VisitorPermit"]);
    assert.strictEqual(calls[1].body, `PermitId=x80b66f1c3b5e7742&Date=${encodeURIComponent(date)}&FromTime=10%3A00`);
    assert.strictEqual(calls[3].body, sent);
    assert.strictEqual(calls[4].body, sent.replace(/([^&=]+)=/g, (m, k) => `visitorPermit%5B${k}%5D=`) + "&__RequestVerificationToken=TEST-TOKEN");
  });
}

test("refuses to book when the confirmation shows another voucher length", async () => {
  const calls = fakeFetch({
    "GET /Permit/VisitorPermit": { body: fs.readFileSync(path.join(__dirname, "fixtures", "visitor-permit-form-all.html"), "utf8") },
    "POST /Permit/GetNonEnforceableCoverage": { json: { Result: "Success" } },
    "GET /Permit/VerifyDateTimeOfVisitorVoucher": { json: { Message: "" } },
    "POST /Permit/GetVisitorVoucherConfirmation": { body: fs.readFileSync(path.join(__dirname, "fixtures", "voucher-confirmation-week.html"), "utf8") }
  });
  await assert.rejects(P.bookOne({ permitId: "x80b66f1c3b5e7742", voucher: { permitVehicleId: "x1", type: "day" }, act: { dk: "2026-11-02", start: 600, type: "day" }, vehicle: { vrn: "TU44VWX", favId: "x01b2acc934a2894c" }, testMode: false }), /different voucher length/);
  assert.ok(!calls.some((c) => c.m === "POST" && c.path === "/Permit/VisitorPermit"));
});

test("cancels a day voucher with the same requests as the live site", async () => {
  const calls = fakeFetch({
    "GET /Permit/CancelVoucherConfirmationPopup": { body: fs.readFileSync(path.join(__dirname, "fixtures", "cancel-popup.html"), "utf8").replace("xd771d26b887ce0ee", "x0cbfde12f3cfd89d") },
    "POST /Permit/CancelVisitorVoucher": { url: "https://parkingpermits.lewisham.gov.uk/Permit/Details?permitId=1977026" }
  });
  assert.strictEqual(await P.cancelBooking("x0cbfde12f3cfd89d"), true);
  assert.strictEqual(calls[0].path, "/Permit/CancelVoucherConfirmationPopup");
  assert.strictEqual(calls[1].body, "__RequestVerificationToken=TEST-TOKEN&Id=x0cbfde12f3cfd89d&ReturnUrl=");
});
