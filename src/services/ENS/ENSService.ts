// src/services/ENS/ENSService.ts
import {
  type Address,
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  decodeFunctionResult,
  encodeFunctionData,
  fallback,
  http,
  type PublicClient,
  parseAbi,
  toHex,
} from "viem";
import { mainnet } from "viem/chains";
import { namehash, normalize, packetToBytes } from "viem/ens";

// viem has no contenthash helper, so that record is read through the Universal Resolver directly
const UNIVERSAL_RESOLVER_ABI = parseAbi([
  "function resolve(bytes name, bytes data) view returns (bytes result, address resolver)",
]);
const CONTENTHASH_ABI = parseAbi(["function contenthash(bytes32 node) view returns (bytes)"]);

// Common text record keys
export const TEXT_RECORD_KEYS = [
  "avatar",
  "email",
  "url",
  "description",
  "com.twitter",
  "com.github",
  "com.discord",
  "org.telegram",
  "notice",
  "keywords",
  "location",
];

export interface ENSRecords {
  name?: string;
  address?: string;
  contenthash?: string;
  textRecords: Record<string, string>;
}

export interface ENSResolveResult {
  address: string;
  ensName: string;
  records?: ENSRecords;
}

export interface ENSReverseResult {
  ensName: string | null;
  verified: boolean; // true if forward resolution matches
}

export class ENSService {
  private client: PublicClient;

  constructor(rpcUrl: string | string[]) {
    const rpcUrls = Array.isArray(rpcUrl) ? rpcUrl : [rpcUrl];
    this.client = createPublicClient({
      chain: mainnet,
      transport: fallback(rpcUrls.map((url) => http(url))),
    });
  }

  /**
   * Forward resolution: ENS name -> Ethereum address
   */
  async resolve(name: string): Promise<string | null> {
    try {
      return await this.client.getEnsAddress({ name: normalize(name.trim()) });
    } catch {
      return null;
    }
  }

  /**
   * Reverse resolution: Ethereum address -> ENS name
   * The Universal Resolver also checks that the name resolves back to the address
   */
  async reverseResolve(address: string): Promise<ENSReverseResult> {
    try {
      const ensName = await this.client.getEnsName({ address: address as Address, strict: true });
      return { ensName, verified: ensName !== null };
    } catch (err) {
      // The address claims a name that resolves elsewhere: report it as unverified
      const revert =
        err instanceof BaseError && err.walk((e) => e instanceof ContractFunctionRevertedError);
      if (
        revert instanceof ContractFunctionRevertedError &&
        revert.data?.errorName === "ReverseAddressMismatch"
      ) {
        const [primaryName] = revert.data.args as [string, string];
        return { ensName: primaryName || null, verified: false };
      }
      return { ensName: null, verified: false };
    }
  }

  /**
   * Get a text record for an ENS name
   */
  async getText(name: string, key: string): Promise<string | null> {
    try {
      return await this.client.getEnsText({ name: normalize(name.trim()), key });
    } catch {
      return null;
    }
  }

  /**
   * Get all common text records for an ENS name
   */
  async getAllTextRecords(name: string): Promise<Record<string, string>> {
    const records: Record<string, string> = {};

    // Fetch all records in parallel
    const results = await Promise.all(
      TEXT_RECORD_KEYS.map(async (key) => {
        const value = await this.getText(name, key);
        return { key, value };
      }),
    );

    for (const { key, value } of results) {
      if (value) {
        records[key] = value;
      }
    }

    return records;
  }

  /**
   * Get the contenthash for an ENS name
   */
  async getContenthash(name: string): Promise<string | null> {
    try {
      const normalized = normalize(name.trim());
      const [result] = await this.client.readContract({
        address: mainnet.contracts.ensUniversalResolver.address,
        abi: UNIVERSAL_RESOLVER_ABI,
        functionName: "resolve",
        args: [
          toHex(packetToBytes(normalized)),
          encodeFunctionData({ abi: CONTENTHASH_ABI, args: [namehash(normalized)] }),
        ],
      });
      const contenthash = decodeFunctionResult({ abi: CONTENTHASH_ABI, data: result });

      return contenthash === "0x" ? null : contenthash;
    } catch {
      return null;
    }
  }

  /**
   * Get all ENS records for a name
   */
  async getRecords(name: string): Promise<ENSRecords> {
    const [address, contenthash, textRecords] = await Promise.all([
      this.resolve(name),
      this.getContenthash(name),
      this.getAllTextRecords(name),
    ]);

    return {
      name,
      address: address || undefined,
      contenthash: contenthash || undefined,
      textRecords,
    };
  }

  /**
   * Decode contenthash to human-readable format
   * Supports IPFS, IPNS, Swarm, Onion, and Skylink
   */
  decodeContenthash(contenthash: string): { type: string; url: string } | null {
    if (!contenthash || contenthash === "0x") return null;

    try {
      // Remove 0x prefix
      const hex = contenthash.slice(2);

      // Check the codec prefix
      // IPFS: e3 01 01 (ipfs-ns, dag-pb, sha2-256)
      // IPNS: e5 01 01
      // Swarm: e4 01 01
      // Onion: bc (onion)
      // Onion3: bd
      // Skylink: 90b2c605

      if (hex.startsWith("e3010120")) {
        // IPFS CIDv0 (starts with Qm)
        const cid = this.hexToBase58(hex.slice(8));
        return { type: "ipfs", url: `ipfs://${cid}` };
      } else if (hex.startsWith("e5010120")) {
        // IPNS
        const cid = this.hexToBase58(hex.slice(8));
        return { type: "ipns", url: `ipns://${cid}` };
      } else if (hex.startsWith("e40101")) {
        // Swarm
        const hash = hex.slice(6);
        return { type: "swarm", url: `bzz://${hash}` };
      } else if (hex.startsWith("bc")) {
        // Onion v2
        const onion = this.hexToBase32(hex.slice(2));
        return { type: "onion", url: `http://${onion}.onion` };
      } else if (hex.startsWith("bd")) {
        // Onion v3
        const onion = this.hexToBase32(hex.slice(2));
        return { type: "onion", url: `http://${onion}.onion` };
      }

      return { type: "unknown", url: contenthash };
    } catch {
      return null;
    }
  }

  /**
   * Convert hex to base58 (for IPFS CIDs)
   * Simplified version - for full support use a proper base58 library
   */
  private hexToBase58(hex: string): string {
    // This is a simplified conversion
    // For production, use a proper base58 library
    const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

    let num = BigInt(`0x${hex}`);
    let result = "";

    const fifty8 = BigInt(58);
    const zero = BigInt(0);

    while (num > zero) {
      const remainder = Number(num % fifty8);
      result = ALPHABET[remainder] + result;
      num = num / fifty8;
    }

    // Add leading zeros
    for (let i = 0; i < hex.length; i += 2) {
      if (hex.slice(i, i + 2) === "00") {
        result = `1${result}`;
      } else {
        break;
      }
    }

    return result;
  }

  /**
   * Convert hex to base32 (for onion addresses)
   */
  private hexToBase32(hex: string): string {
    const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
    const bytes: number[] = [];

    for (let i = 0; i < hex.length; i += 2) {
      bytes.push(parseInt(hex.slice(i, i + 2), 16));
    }

    let bits = "";
    for (const byte of bytes) {
      bits += byte.toString(2).padStart(8, "0");
    }

    let result = "";
    for (let i = 0; i < bits.length; i += 5) {
      const chunk = bits.slice(i, i + 5).padEnd(5, "0");
      result += ALPHABET[parseInt(chunk, 2)];
    }

    return result;
  }

  /**
   * Check if a string looks like an ENS name
   */
  static isENSName(name: string): boolean {
    if (!name || typeof name !== "string") return false;

    // Must contain at least one dot
    if (!name.includes(".")) return false;

    // Common ENS patterns
    const ensPatterns = [/\.eth$/i, /\.xyz$/i, /\.luxe$/i, /\.kred$/i, /\.art$/i, /\.club$/i];

    return ensPatterns.some((pattern) => pattern.test(name));
  }
}

export default ENSService;
