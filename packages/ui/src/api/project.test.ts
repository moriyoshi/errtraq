import type { QueryClient } from "@tanstack/solid-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deleteProject, deletionConfirmed } from "./project";
import { canAdminProject } from "./queries";

const mocks = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("./instance", () => ({ api: { get: mocks.get } }));
afterEach(() => mocks.get.mockReset());

describe("project deletion", () => {
  it("shows the action only to a token that carries project:admin", () => {
    expect(canAdminProject(["project:admin"])).toBe(true);
    expect(canAdminProject(["event:read", "event:write", "alerts:write"])).toBe(
      false,
    );
    // An unreported scope list does not allow a destructive action.
    expect(canAdminProject(undefined)).toBe(false);
  });
  it("enables the button only once the slug is typed exactly", () => {
    expect(deletionConfirmed("", "web")).toBe(false);
    expect(deletionConfirmed("we", "web")).toBe(false);
    expect(deletionConfirmed("WEB", "web")).toBe(false);
    expect(deletionConfirmed("web", "web")).toBe(true);
    expect(deletionConfirmed(" web ", "web")).toBe(true);
    expect(deletionConfirmed("", "")).toBe(false);
  });
  it("calls DELETE, then drops the project's queries and refreshes the list", async () => {
    mocks.get.mockResolvedValue(null);
    const qc = {
      removeQueries: vi.fn(),
      invalidateQueries: vi.fn().mockResolvedValue(undefined),
    } as unknown as QueryClient;
    await deleteProject(qc, "my org", "web");
    expect(mocks.get).toHaveBeenCalledWith(
      "/api/0/projects/my%20org/web/",
      expect.anything(),
      { method: "DELETE" },
    );
    expect(qc.removeQueries).toHaveBeenCalledWith({
      queryKey: ["project", "my org", "web"],
    });
    expect(qc.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["projects", "my org"],
    });
  });
  it("leaves the caches alone when the request fails", async () => {
    mocks.get.mockRejectedValue(new Error("Insufficient scope"));
    const qc = {
      removeQueries: vi.fn(),
      invalidateQueries: vi.fn(),
    } as unknown as QueryClient;
    await expect(deleteProject(qc, "org", "web")).rejects.toThrow(
      "Insufficient scope",
    );
    expect(qc.removeQueries).not.toHaveBeenCalled();
    expect(qc.invalidateQueries).not.toHaveBeenCalled();
  });
});
