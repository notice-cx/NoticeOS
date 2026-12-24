import { JOURNEY_NTASKS_ORIGIN, JOURNEY_NTASKS_PATH } from "./ntasks-origin.mjs";

// The fixture Ntasks, for the journeys that sign a person in to it. Every
// request the browser sends to its address, a page's call or a full-page trip
// to its sign-in, is sent instead to the fixture server, which answers it as
// that Ntasks (ntasks-fixture.ts) from the same state the Tower's own server
// reaches with the installation's credential. The browser follows Ntasks's
// redirect back to the Tower itself, so no hop leaves the fixture.

/** Register on each page so the offline guard waits for pending refreshes
 * before closing the context that owns their fetched responses. */
export async function installFixtureNtasks(page, base) {
  await page.route(`${JOURNEY_NTASKS_ORIGIN}/**`, async (route) => {
    const request = route.request();
    const asked = new URL(request.url());
    // A page's call carries its origin, which Ntasks answers only for a
    // registered app; a navigation carries none.
    const headers = { ...(await request.allHeaders()), ...(request.isNavigationRequest() ? {} : { origin: base }) };
    const response = await route.fetch({ url: `${base}${JOURNEY_NTASKS_PATH}${asked.pathname}${asked.search}`, headers, maxRedirects: 0 });
    await route.fulfill({ response });
  });
}
