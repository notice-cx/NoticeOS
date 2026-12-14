import { act, fireEvent, render, waitFor } from "./render";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it } from "vitest";
import type { SiteIcons } from "@noticeos/contract/site-icons";
import { PropertyFavicon, propertyIconSources } from "@/components/PropertyFavicon";
import { ProductCover } from "@/components/ProductCover";

const LIGHT = "https://www.example.com/brand/icon-32.png";
const DARK = "https://www.example.com/brand/icon-32-dark.png";
const FAVICON = "https://example.com/favicon.ico";

function icons(light: string | null, dark: string | null): SiteIcons {
  return { light, dark, readAt: "2026-10-17T04:00:00.000Z", outcome: light || dark ? "read" : "no-icon" };
}

function drawn(container: HTMLElement): HTMLImageElement | null {
  return container.querySelector<HTMLImageElement>("[data-property-favicon] img");
}

function initial(container: HTMLElement): string | null {
  return container.querySelector("[data-property-favicon] [data-initial]")?.getAttribute("data-initial") ?? null;
}

afterEach(() => document.documentElement.classList.remove("light"));

describe("Product identity", () => {
  it("uses the product’s selected image, keeps it through a site change and falls back locally", () => {
    const client = new QueryClient();
    const id = "meadow.example", selected = "a".repeat(64), latest = "b".repeat(64);
    const wall = (cover?: string) => client.setQueryData(["wall"], {
      assets: [{ id, icons: { cover: latest } }], dashboard: { sites: { [id]: { cover } } },
    });
    const picture = "data:image/webp;base64,AQID";
    client.setQueryData(["product-cover", id, selected], picture);
    client.setQueryData(["product-cover", id, latest], "data:image/png;base64,AQID");
    wall(selected);
    const { container } = render(<QueryClientProvider client={client}>
      <ProductCover id={id} name="Meadow" />
    </QueryClientProvider>);
    expect(container.querySelector("img")).toHaveAttribute("src", picture);
    act(() => { wall(); });
    expect(container.querySelector("img")?.src).toMatch(/^data:image\/png/);
    act(() => { wall("pattern"); });
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("[data-initial]")).toHaveAttribute("data-initial", "M");
  });

  it.each(["pinwell.example", "trailnotes.example"])("keeps the cover and icon local to %s", (id) => {
    const { container, rerender } = render(<>
      <ProductCover id={id} name="Library" />
      <PropertyFavicon domain={id} displayName="Library" />
    </>);
    const src = drawn(container)?.getAttribute("src");
    expect(src).toMatch(/^\/(?!\/)/);
    expect(container.querySelector("[data-product-cover] img")).toHaveAttribute("src", src);
    rerender(<ProductCover id="unrelated.example" name="Pinwell" />);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("[data-initial]")).toHaveAttribute("data-initial", "P");
  });
});

describe("PropertyFavicon draws the icon an asset declares for the surface", () => {
  it("draws the dark icon on a dark surface when the asset declares both", () => {
    const { container } = render(
      <PropertyFavicon domain="example.com" displayName="Example" icons={icons(LIGHT, DARK)} scheme="dark" />,
    );
    expect(drawn(container)).toHaveAttribute("src", DARK);
  });

  it("draws the light icon on a dark surface when the asset declares no dark one", () => {
    const { container } = render(
      <PropertyFavicon domain="example.com" displayName="Example" icons={icons(LIGHT, null)} scheme="dark" />,
    );
    expect(drawn(container)).toHaveAttribute("src", LIGHT);
  });

  it("draws the light icon on the light desk", () => {
    document.documentElement.classList.add("light");
    const { container } = render(
      <PropertyFavicon domain="example.com" displayName="Example" icons={icons(LIGHT, DARK)} />,
    );
    expect(drawn(container)).toHaveAttribute("src", LIGHT);
  });

  it("draws /favicon.ico when the card carries no icons", () => {
    for (const none of [undefined, null, icons(null, null)]) {
      const { container, unmount } = render(
        <PropertyFavicon domain="example.com" displayName="Example" icons={none} scheme="dark" />,
      );
      expect(drawn(container)).toHaveAttribute("src", FAVICON);
      unmount();
    }
    // A dark-only mark is drawn for a dark background, never on a light one.
    expect(propertyIconSources("example.com", icons(null, DARK), "light")).toEqual([FAVICON]);
  });

  it("falls back from a declared icon that fails to /favicon.ico, and then to the initial", () => {
    const { container } = render(
      <PropertyFavicon domain="example.com" displayName="Example" icons={icons(LIGHT, DARK)} scheme="dark" />,
    );
    expect(initial(container)).toBe("E");
    fireEvent.error(drawn(container)!);
    expect(drawn(container)).toHaveAttribute("src", FAVICON);
    expect(initial(container)).toBe("E");
    fireEvent.error(drawn(container)!);
    expect(drawn(container)).toBeNull();
    expect(initial(container)).toBe("E");
  });

  it("switches to the other scheme's icon when the desk's theme is toggled, without a reload", async () => {
    const { container } = render(
      <PropertyFavicon domain="example.com" displayName="Example" icons={icons(LIGHT, DARK)} />,
    );
    expect(drawn(container)).toHaveAttribute("src", DARK);
    fireEvent.load(drawn(container)!);
    expect(initial(container)).toBeNull();

    act(() => document.documentElement.classList.add("light"));
    await waitFor(() => expect(drawn(container)).toHaveAttribute("src", LIGHT));
    // The new source starts again: the initial holds the place until it loads.
    expect(initial(container)).toBe("E");
    fireEvent.load(drawn(container)!);
    expect(initial(container)).toBeNull();

    act(() => document.documentElement.classList.remove("light"));
    await waitFor(() => expect(drawn(container)).toHaveAttribute("src", DARK));
  });
});
