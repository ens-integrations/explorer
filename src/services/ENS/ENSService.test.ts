import { encodeAbiParameters, encodeErrorResult, parseAbi, parseAbiParameters } from "viem";
import { mainnet } from "viem/chains";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ENSService } from "./ENSService";

const ADDRESS = "0x2222222222222222222222222222222222222222";
const OTHER_ADDRESS = "0x1111111111111111111111111111111111111111";

function mockRpc(reply: object) {
  const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const { id } = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ jsonrpc: "2.0", id, ...reply }), {
      headers: { "Content-Type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("ENSService", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("resolves names through the Universal Resolver", async () => {
    const record = encodeAbiParameters(parseAbiParameters("address"), [ADDRESS]);
    const fetchMock = mockRpc({
      result: encodeAbiParameters(parseAbiParameters("bytes, address"), [record, OTHER_ADDRESS]),
    });

    expect(await new ENSService("https://rpc.example").resolve("name.eth")).toBe(ADDRESS);

    const targets = fetchMock.mock.calls.map(
      ([, init]) => JSON.parse(String(init?.body)).params[0].to,
    );
    expect(targets).toEqual([mainnet.contracts.ensUniversalResolver.address]);
  });

  it("reports a primary name that resolves elsewhere as unverified", async () => {
    mockRpc({
      error: {
        code: 3,
        message: "execution reverted",
        data: encodeErrorResult({
          abi: parseAbi(["error ReverseAddressMismatch(string primary, bytes primaryAddress)"]),
          args: ["name.eth", OTHER_ADDRESS],
        }),
      },
    });

    expect(await new ENSService("https://rpc.example").reverseResolve(ADDRESS)).toEqual({
      ensName: "name.eth",
      verified: false,
    });
  });
});
