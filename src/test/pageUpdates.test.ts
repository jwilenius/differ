import { describe, expect, it } from "vitest";
import { PageUpdates } from "../host/vscode/pageUpdates";

describe("PageUpdates", () => {
  it("holds updates back until the page is ready, then sends them in order", () => {
    const posted: object[] = [];
    const updates = new PageUpdates((update) => posted.push(update));

    updates.add({ update: 1 });
    updates.add({ update: 2 });
    expect(posted).toEqual([]);
    updates.onReady();

    expect(posted).toEqual([{ update: 1 }, { update: 2 }]);
  });

  it("sends an update at once to a page that is ready", () => {
    const posted: object[] = [];
    const updates = new PageUpdates((update) => posted.push(update));
    updates.onReady();

    updates.add({ update: 1 });

    expect(posted).toEqual([{ update: 1 }]);
  });

  it("sends everything again to a page that loaded anew, as after moving to another window", () => {
    const posted: object[] = [];
    const updates = new PageUpdates((update) => posted.push(update));
    updates.onReady();
    updates.add({ update: 1 });
    posted.length = 0;

    updates.onReady();

    expect(posted).toEqual([{ update: 1 }]);
  });
});
