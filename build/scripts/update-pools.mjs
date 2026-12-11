import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataPath = path.join(root, "data", "rickle.js");
const factorySelector = "0xc45a0155";
const isDryRun = process.argv.includes("--dry-run");
let requestId = 0;
let lastGeckoRequestAt = 0;

async function fetchJson(url, description) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
    if (response.status === 429 && attempt < 3) {
      const retryAfter = Number(response.headers.get("retry-after"));
      await new Promise((resolve) => setTimeout(resolve, Number.isFinite(retryAfter) && retryAfter > 0
        ? retryAfter * 3000
        : (attempt + 1) * 10000));
      continue;
    }
    if (!response.ok) {
      throw new Error(`${description} returned HTTP ${response.status}`);
    }
    return response.json();
  }
  throw new Error(`${description} rate limit retry limit exceeded.`);
}

async function fetchGeckoJson(url, description) {
  const wait = Math.max(0, 2200 - (Date.now() - lastGeckoRequestAt));
  if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
  lastGeckoRequestAt = Date.now();
  return fetchJson(url, description);
}

async function loadData() {
  const source = await readFile(dataPath, "utf8");
  const context = { window: {} };
  vm.runInNewContext(source, context, { filename: dataPath });
  const data = context.window.RICKLE_DATA;
  if (!data || !Array.isArray(data.chains) || !Array.isArray(data.routerRegistry) || !Array.isArray(data.poolManagers)) {
    throw new Error("data/rickle.js must define chains, routerRegistry, and poolManagers.");
  }
  return data;
}

function isAddress(value) {
  return typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value);
}

function dexName(dexId) {
  if (isAddress(dexId)) return "Unknown DEX";
  const known = {
    pancakeswap: "PancakeSwap",
    quickswap: "QuickSwap",
    sushiswap: "SushiSwap",
    uniswap: "Uniswap",
  };
  const key = dexId.toLowerCase().replace(/[-_\s]/g, "");
  return known[key] || dexId.replace(/[-_]/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function dexLogo(dexId) {
  if (isAddress(dexId)) return { logo: "other", mark: "?" };
  const value = dexId.toLowerCase();
  if (value.includes("quick")) return { logo: "quickswap", mark: "S" };
  if (value.includes("uniswap")) return { logo: "uniswap", mark: "U" };
  if (value.includes("pancake")) return { logo: "pancake", mark: "P" };
  if (value.includes("sushi")) return { logo: "sushi", mark: "S" };
  return { logo: "other", mark: dexId.slice(0, 1).toUpperCase() || "?" };
}

function getVersion(value) {
  const match = /(?:^|[-_\s])v([234])(?:$|[-_\s])/i.exec(value || "");
  return match ? `v${match[1]}` : null;
}

function canonicalDexId(value) {
  return value.toLowerCase().replace(/[-_\s]/g, "");
}

function findRouter(data, chain, dexId, version) {
  const chainIds = [chain.dexScreenerId, chain.geckoTerminalId];
  const entry = data.routerRegistry.find((router) =>
    chainIds.includes(router.chainId) &&
    (router.dexIds || [router.dexId]).some((id) => canonicalDexId(id) === canonicalDexId(dexId)) &&
    router.version === version &&
    isAddress(router.address),
  );
  return entry || null;
}

function findPoolManager(data, chain, dexId) {
  const chainIds = [chain.dexScreenerId, chain.geckoTerminalId];
  const isUniswapV4 = canonicalDexId(dexId).includes("uniswapv4");
  return data.poolManagers.find((manager) =>
    chainIds.includes(manager.chainId) &&
    (manager.dexId === dexId || (isUniswapV4 && canonicalDexId(manager.dexId).includes("uniswapv4"))) &&
    isAddress(manager.address),
  ) || null;
}

function rpcUrlFor(chain) {
  return process.env[`RICKLE_RPC_${chain.symbol}`] || chain.rpcUrl;
}

async function rpcRequest(url, method, params) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params }),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    throw new Error(`RPC returned HTTP ${response.status}`);
  }
  const result = await response.json();
  if (result.error) {
    throw new Error(result.error.message || "RPC request failed");
  }
  return result.result;
}

async function checkRpc(chain) {
  try {
    const result = await rpcRequest(rpcUrlFor(chain), "eth_chainId", []);
    const actualChainId = Number.parseInt(result, 16);
    if (actualChainId !== chain.chainId) {
      return { available: false, message: `wrong chain ID ${actualChainId}` };
    }
    return { available: true };
  } catch (error) {
    return { available: false, message: error.message };
  }
}

async function getFactory(pairAddress, rpcUrl) {
  let result;
  try {
    result = await rpcRequest(rpcUrl, "eth_call", [
      { to: pairAddress, data: factorySelector },
      "latest",
    ]);
  } catch (error) {
    if (/revert|execution failed|invalid opcode/i.test(error.message)) {
      return { address: null, status: "unsupported" };
    }
    throw error;
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(result)) {
    return { address: null, status: "unsupported" };
  }
  const address = `0x${result.slice(-40)}`;
  if (!isAddress(address) || /^0x0{40}$/i.test(address)) {
    return { address: null, status: "unsupported" };
  }
  return { address, status: "resolved" };
}

function normalizePair(data, chain, pair) {
  const tokenAddress = chain.contract.toLowerCase();
  const baseMatches = pair.baseToken?.address?.toLowerCase() === tokenAddress;
  const quoteMatches = pair.quoteToken?.address?.toLowerCase() === tokenAddress;
  if (!baseMatches && !quoteMatches) return null;
  const pairAddress = isAddress(pair.pairAddress) ? pair.pairAddress : null;
  const poolId = isPoolId(pair.pairAddress) ? pair.pairAddress : null;
  if ((!pairAddress && !poolId) || !pair.dexId) return null;

  const dex = dexName(pair.dexId);
  const { logo, mark } = dexLogo(pair.dexId);
  const version = Array.isArray(pair.labels) && pair.labels.length
    ? pair.labels.join(", ")
    : getVersion(pair.dexId);
  const router = findRouter(data, chain, pair.dexId, getVersion(version));
  const manager = poolId ? findPoolManager(data, chain, pair.dexId) : null;
  const baseSymbol = pair.baseToken?.symbol?.toUpperCase() || "?";
  const quoteSymbol = pair.quoteToken?.symbol?.toUpperCase() || "?";
  return {
    chainSymbol: chain.symbol,
    chainId: chain.dexScreenerId,
    pair: `${baseSymbol}/${quoteSymbol}`,
    baseToken: pair.baseToken,
    quoteToken: pair.quoteToken,
    pairAddress,
    poolId,
    dex,
    dexId: pair.dexId,
    dexVersion: version,
    url: pair.url || null,
    dexScreenerUrl: pair.url || null,
    liquidityUsd: pair.liquidity?.usd ?? null,
    factoryAddress: manager?.address || null,
    factoryStatus: manager ? "pool-manager" : poolId ? "unknown" : "pending",
    factoryType: manager ? "singleton-pool-manager" : null,
    routerAddress: manager?.routerAddress || router?.address || null,
    routerStatus: manager?.routerAddress || router ? "resolved" : "unknown",
    routerSource: manager?.sourceUrl || router?.sourceUrl || null,
    logo,
    mark,
    sources: ["DexScreener"],
    _source: "DexScreener",
    _chain: chain,
    _apiPair: pair,
  };
}

function isPoolId(value) {
  return typeof value === "string" && /^0x[0-9a-fA-F]{64}$/.test(value);
}

async function discoverDexScreenerChain(data, chain) {
  const endpoint = `https://api.dexscreener.com/token-pairs/v1/${encodeURIComponent(chain.dexScreenerId)}/${encodeURIComponent(chain.contract)}`;
  const response = await fetchJson(endpoint, `DEX Screener (${chain.symbol})`);
  if (!Array.isArray(response)) {
    throw new Error(`DEX Screener returned an unexpected response for ${chain.symbol}.`);
  }

  return response
    .map((pair) => normalizePair(data, chain, pair))
    .filter(Boolean);
}

function includedAttributes(included, relationship, type) {
  const reference = relationship?.data;
  if (!reference) return {};
  const attributes = included.get(`${type}:${reference.id}`);
  if (attributes) return attributes.attributes || attributes;
  const address = reference.id.slice(reference.id.lastIndexOf("_") + 1);
  return { address };
}

function normalizeGeckoPool(data, chain, pool, included) {
  const attributes = pool.attributes || {};
  const relationships = pool.relationships || {};
  const baseToken = includedAttributes(included, relationships.base_token, "token");
  const quoteToken = includedAttributes(included, relationships.quote_token, "token");
  const tokenAddress = chain.contract.toLowerCase();
  if (baseToken.address?.toLowerCase() !== tokenAddress && quoteToken.address?.toLowerCase() !== tokenAddress) {
    return null;
  }

  const identifier = attributes.address;
  const pairAddress = isAddress(identifier) ? identifier : null;
  const poolId = isPoolId(identifier) ? identifier : null;
  if ((!pairAddress && !poolId) || !relationships.dex?.data?.id) return null;

  const dexId = relationships.dex.data.id;
  const dexAttributes = included.get(`dex:${dexId}`) || {};
  const version = getVersion(dexId);
  const router = findRouter(data, chain, dexId, version);
  const manager = poolId ? findPoolManager(data, chain, dexId) : null;
  const { logo, mark } = dexLogo(dexId);
  const baseSymbol = baseToken.symbol?.toUpperCase() || "?";
  const quoteSymbol = quoteToken.symbol?.toUpperCase() || "?";
  const geckoUrl = `https://www.geckoterminal.com/${chain.geckoTerminalId}/pools/${identifier}`;
  const reserveUsd = Number(attributes.reserve_in_usd);

  return {
    chainSymbol: chain.symbol,
    chainId: chain.dexScreenerId,
    pair: `${baseSymbol}/${quoteSymbol}`,
    baseToken,
    quoteToken,
    pairAddress,
    poolId,
    dex: dexAttributes.name || dexName(dexId),
    dexId,
    dexVersion: version,
    url: geckoUrl,
    geckoTerminalUrl: geckoUrl,
    liquidityUsd: Number.isFinite(reserveUsd) ? reserveUsd : null,
    factoryAddress: manager?.address || null,
    factoryStatus: manager ? "pool-manager" : poolId ? "unknown" : "pending",
    factoryType: manager ? "singleton-pool-manager" : null,
    routerAddress: manager?.routerAddress || router?.address || null,
    routerStatus: manager?.routerAddress || router ? "resolved" : "unknown",
    routerSource: manager?.sourceUrl || router?.sourceUrl || null,
    logo,
    mark,
    sources: ["GeckoTerminal"],
    _source: "GeckoTerminal",
    _chain: chain,
    _apiPair: null,
  };
}

async function discoverGeckoTerminalChain(data, chain) {
  const pools = [];
  for (let page = 1; page <= 10; page++) {
    const query = new URLSearchParams({
      include: "base_token,quote_token,dex",
      include_inactive_source: "true",
      page: String(page),
    });
    const endpoint = `https://api.geckoterminal.com/api/v2/networks/${encodeURIComponent(chain.geckoTerminalId)}/tokens/${encodeURIComponent(chain.contract)}/pools?${query}`;
    const response = await fetchGeckoJson(endpoint, `GeckoTerminal (${chain.symbol}, page ${page})`);
    if (!Array.isArray(response.data)) {
      throw new Error(`GeckoTerminal returned an unexpected response for ${chain.symbol}, page ${page}.`);
    }

    const included = new Map((response.included || []).map((item) => [`${item.type}:${item.id}`, item.attributes || {}]));
    pools.push(...response.data.map((pool) => normalizeGeckoPool(data, chain, pool, included)).filter(Boolean));
    if (response.data.length < 20) return pools;
  }
  console.warn(`${chain.symbol}: GeckoTerminal page limit reached; more pools may exist.`);
  return pools;
}

function mergePools(pools) {
  const merged = new Map();
  for (const pool of pools) {
    const identity = pool.poolId || pool.pairAddress;
    if (!identity) continue;
    const key = `${pool.chainId}:${identity.toLowerCase()}`;
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, pool);
      continue;
    }

    existing.sources = [...new Set([
      ...(Array.isArray(existing.sources) ? existing.sources : []),
      ...(Array.isArray(pool.sources) ? pool.sources : []),
    ])];
    if (pool.dexScreenerUrl) {
      existing.dexScreenerUrl = pool.dexScreenerUrl;
      existing.url = pool.dexScreenerUrl;
    }
    if (pool.geckoTerminalUrl) existing.geckoTerminalUrl = pool.geckoTerminalUrl;
    if (pool.liquidityUsd !== null && pool.liquidityUsd !== undefined) {
      existing.liquidityUsd = pool.liquidityUsd;
    }
    if (!existing.dexVersion && pool.dexVersion) existing.dexVersion = pool.dexVersion;
    if (!existing.factoryAddress && pool.factoryAddress) {
      existing.factoryAddress = pool.factoryAddress;
      existing.factoryStatus = pool.factoryStatus;
      existing.factoryType = pool.factoryType;
    }
    if (!existing.routerAddress && pool.routerAddress) {
      existing.routerAddress = pool.routerAddress;
      existing.routerStatus = pool.routerStatus;
      existing.routerSource = pool.routerSource;
    }
    if (!existing._apiPair && pool._apiPair) existing._apiPair = pool._apiPair;
  }
  return [...merged.values()];
}

async function resolveFactories(pools, rpcStatuses) {
  let next = 0;
  const workers = Array.from({ length: 4 }, async () => {
    while (next < pools.length) {
      const pool = pools[next++];
      const chain = pool._chain;
      const rpcStatus = rpcStatuses.get(chain.symbol);

      if (pool.factoryStatus !== "pending") continue;
      if (!rpcStatus.available) {
        pool.factoryStatus = "rpc-unavailable";
        continue;
      }

      try {
        const result = await getFactory(pool.pairAddress, rpcUrlFor(chain));
        pool.factoryAddress = result.address;
        pool.factoryStatus = result.status;
      } catch (error) {
        pool.factoryStatus = "rpc-error";
        console.warn(`Factory lookup failed for ${pool.pairAddress} (${chain.symbol}): ${error.message}`);
      }
    }
  });
  await Promise.all(workers);
}

function updateExchangeLinks(data, pools) {
  data.chains.forEach((chain) => {
    const seen = new Set();
    chain.dexes = pools
      .filter((pool) => pool.chainSymbol === chain.symbol)
      .filter((pool) => !seen.has(pool.dexId) && seen.add(pool.dexId))
      .map((pool) => ({
        name: pool.dex,
        logo: pool.mark,
        url: pool.url || "#",
      }));
  });
}

async function main() {
  const data = await loadData();
  if (!data.chains.length || data.chains.some((chain) =>
    !chain.contract || !chain.dexScreenerId || !chain.geckoTerminalId || !chain.rpcUrl,
  )) {
    throw new Error("Every configured chain needs token, DEX Screener, GeckoTerminal, and RPC configuration.");
  }

  const discoveredPools = [];
  const failedSources = [];
  let successfulSources = 0;
  for (const chain of data.chains) {
    let chainFailed = false;
    try {
      discoveredPools.push(...await discoverGeckoTerminalChain(data, chain));
      successfulSources++;
    } catch (error) {
      chainFailed = true;
      failedSources.push({ chain: chain.symbol, source: "GeckoTerminal", message: error.message });
      console.warn(`GeckoTerminal discovery failed for ${chain.symbol}; continuing with other sources: ${error.message}`);
    }

    try {
      discoveredPools.push(...await discoverDexScreenerChain(data, chain));
      successfulSources++;
    } catch (error) {
      chainFailed = true;
      failedSources.push({ chain: chain.symbol, source: "DEX Screener", message: error.message });
      console.warn(`DEX Screener discovery failed for ${chain.symbol}; continuing with other sources: ${error.message}`);
    }

    if (chainFailed) {
      const cachedPools = data.pools
        .filter((pool) => pool.chainSymbol === chain.symbol)
        .map((pool) => ({
          ...pool,
          sources: Array.isArray(pool.sources) ? pool.sources : ["Cached"],
          _chain: chain,
          _apiPair: null,
        }));
      discoveredPools.push(...cachedPools);
      if (cachedPools.length) {
        console.warn(`${chain.symbol}: preserving ${cachedPools.length} previously indexed pools because discovery was incomplete.`);
      }
    }
  }

  if (!successfulSources) {
    throw new Error("All pool discovery requests failed; existing data/rickle.js was left unchanged.");
  }
  const pools = mergePools(discoveredPools);
  const rpcStatusEntries = await Promise.all(data.chains.map(async (chain) => [chain.symbol, await checkRpc(chain)]));
  const rpcStatuses = new Map(rpcStatusEntries);
  for (const chain of data.chains) {
    const status = rpcStatuses.get(chain.symbol);
    if (!status.available) {
      console.warn(`Factory lookups disabled for ${chain.symbol}: ${status.message}`);
    }
  }

  await resolveFactories(pools, rpcStatuses);
  pools.sort((left, right) => (right.liquidityUsd || 0) - (left.liquidityUsd || 0));

  const uniquePools = new Map();
  for (const pool of pools) {
    const identity = pool.poolId || pool.pairAddress;
    const key = `${pool.chainId}:${identity.toLowerCase()}`;
    if (!uniquePools.has(key)) uniquePools.set(key, pool);
    delete pool._chain;
    delete pool._apiPair;
    delete pool._source;
  }
  data.pools = [...uniquePools.values()];
  updateExchangeLinks(data, data.pools);
  data.updatedAt = new Date().toISOString();

  const unresolvedFactories = data.pools.filter((pool) => !pool.factoryAddress).length;
  const unknownRouters = data.pools.filter((pool) => !pool.routerAddress).length;
  for (const chain of data.chains) {
    const chainPools = data.pools.filter((pool) => pool.chainSymbol === chain.symbol);
    const geckoCount = chainPools.filter((pool) => pool.sources?.includes("GeckoTerminal")).length;
    const dexScreenerCount = chainPools.filter((pool) => pool.sources?.includes("DexScreener")).length;
    console.log(`${chain.symbol}: ${chainPools.length} unique pools (${geckoCount} GeckoTerminal, ${dexScreenerCount} DEX Screener).`);
  }
  if (failedSources.length) {
    console.warn(`Pool data updated partially: ${failedSources.length} source request(s) failed; successful results were saved.`);
  }
  console.log(`Factory addresses unresolved: ${unresolvedFactories}; router addresses unknown: ${unknownRouters}.`);

  if (!isDryRun) {
    await writeFile(dataPath, `window.RICKLE_DATA = ${JSON.stringify(data, null, 2)};\n`, "utf8");
    console.log("Updated data/rickle.js. Reload index.html to see the results.");
  } else {
    console.log("Dry run complete; data/rickle.js was not changed.");
  }
}

main().catch((error) => {
  console.error(`Pool update failed: ${error.message}`);
  process.exitCode = 1;
});
