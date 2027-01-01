/** A bot's rule in the words of a page's code, and the tests that prove it. Both
 * are made from the rule's own conditions, so they never say more than it does. */

import type { BotFix } from "@noticeos/contract/bot-detector";

export type Conditions = NonNullable<BotFix["conditions"]>;

const code = (value: string): string => `\`${value}\``;
const oneOf = (values: readonly string[]): string => values.join(" or ");

/** The mark that only this browser puts into the user agent. */
const OWN_MARK: Record<string, readonly string[]> = {
  Edge: ["Edg/", "EdgA/", "EdgiOS/"],
  Opera: ["OPR/"],
  Firefox: ["Firefox/", "FxiOS/"],
  "Samsung Internet": ["SamsungBrowser/"],
};

/** How code tells this browser from those that borrow its name. Chrome's and
 * Safari's names are in most user agents, so finding the name proves nothing. */
function browserInCode(browser: string, systems: readonly string[]): string {
  if (browser === "Chrome") {
    const phone = systems.includes("Android") ? ` On Android, ${code("SamsungBrowser/")} and ${code("; wv)")} are other browsers too.` : "";
    const apple = systems.includes("iOS") ? ` On an iPhone or iPad it holds ${code("CriOS/")} instead.` : "";
    return `the user agent holds ${code("Chrome/")} and ends in ${code("Safari/")} and a number. Searching for "Chrome" alone would also leave out real people with Edge and Opera, which say Chrome too and add their own name at the end.${phone}${apple}`;
  }
  if (browser === "Safari") {
    return `the user agent holds ${code("Version/")} and ${code("Safari/")}, and none of ${["Chrome/", "CriOS/", "FxiOS/", "EdgiOS/"].map(code).join(", ")}. Searching for "Safari" alone would also leave out real people with Chrome, Edge and Opera, which say Safari too.`;
  }
  const marks = OWN_MARK[browser];
  return marks ? `the user agent holds ${oneOf(marks.map(code))}.`
    : `look up what ${browser} calls itself in the user agent, and make sure that no other browser matches. Many also say Chrome or Safari.`;
}

const SYSTEM_MARK: Record<string, string> = {
  Windows: code("Windows"),
  Macintosh: code("Macintosh"),
  Linux: `${code("Linux")} and not ${code("Android")}, which says Linux too`,
  "Chrome OS": code("CrOS"),
  Android: code("Android"),
  iOS: `${code("iPhone")} or ${code("iPad")}`,
};

/** Each condition as Google Analytics reports it, and how code sees it. */
export function rulesInCode({ browsers, operatingSystems, screens }: Conditions): string[] {
  const values = (list: readonly string[]) => oneOf(list.map(code));
  return [
    `Browser is ${values(browsers)}: ${browsers.map((browser) => browserInCode(browser, operatingSystems)).join(" Or ")}`,
    `Operating system is ${values(operatingSystems)}: the user agent holds ${operatingSystems.map((system) => SYSTEM_MARK[system] ?? `the name of ${system}`).join(", or ")}.`,
    `Screen resolution is ${values(screens)}: ${screens.map((screen) => {
      const [width, height] = screen.split("x");
      return `${code("screen.width")} is ${width} and ${code("screen.height")} is ${height}`;
    }).join(", or ")}.`,
  ];
}

const SYSTEM: Record<string, string> = { Macintosh: "a Mac", "Chrome OS": "a Chromebook", iOS: "an iPhone" };
const named = (system: string): string => SYSTEM[system] ?? system;
const size = (screen: string): string => screen.replace("x", " × ");

/** One visit that meets the rule, and one for each condition that differs in
 * nothing else. */
export function ruleTests({ browsers, operatingSystems, screens }: Conditions): string[] {
  const [screen = ""] = screens;
  const [width = "", height = ""] = screen.split("x");
  const other = (values: readonly string[], not: readonly string[]) => values.find((value) => !not.includes(value))!;
  // The nearest browser is the one that a careless rule takes with it.
  const browser = other(browsers.includes("Chrome") ? ["Edge", "Opera"] : ["Chrome", "Firefox"], browsers);
  const system = other(["Windows", "Macintosh", "Linux", "Android"], operatingSystems);
  return [
    `${oneOf(browsers)} on ${oneOf(operatingSystems.map(named))} with a ${size(screen)} screen, set in the browser's developer tools: not counted.`,
    `The same with another browser, ${browser}: counted.`,
    `The same with another system, ${named(system)}: counted.`,
    `The same with another screen size, ${width} × ${Number(height) - 1} and then ${Number(width) - 1} × ${height}: counted.`,
  ];
}
