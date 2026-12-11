const DATA = window.RICKLE_DATA;

if (!DATA || !Array.isArray(DATA.chains) || !Array.isArray(DATA.pools)) {
  throw new Error("Missing Rickle data. Load data/rickle.js before js/app.js.");
}

let current = DATA.chains[0];

function logoClass(name) {
  if (name.includes("Quick")) return "quickswap";
  if (name.includes("Uniswap")) return "uniswap";
  if (name.includes("Pancake")) return "pancake";
  if (name.includes("Sushi")) return "sushi";
  return "other";
}

function logoMark(name) {
  if (name.includes("Quick")) return "S";
  if (name.includes("Uniswap")) return "U";
  if (name.includes("Pancake")) return "P";
  if (name.includes("Sushi")) return "S";
  return name.slice(0, 1).toUpperCase() || "?";
}

function safePoolUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && ["dexscreener.com", "www.geckoterminal.com"].includes(url.hostname)
      ? url.href
      : "#";
  } catch {
    return "#";
  }
}

function render() {
  document.getElementById("chain-name").textContent = current.name;
  document.getElementById("contract").textContent = current.contract;

  const explorer = document.getElementById("explorer");
  explorer.href = current.explorerUrl;
  explorer.innerHTML = `${current.explorer} <span>↗</span>`;

  const chains = document.getElementById("chains");
  chains.innerHTML = "";

  DATA.chains.forEach((chain) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "chain";
    if (chain.symbol === current.symbol) button.classList.add("active");
    button.innerHTML = `
            <span class="chain-icon">${chain.icon}</span>
            <span class="chain-name-text">${chain.symbol}</span>
        `;
    button.onclick = () => {
      current = chain;
      render();
    };
    chains.appendChild(button);
  });

  const dexes = document.getElementById("dexes");
  dexes.innerHTML = "";
  if (!current.dexes.length) {
    dexes.textContent = DATA.updatedAt
      ? "No indexed exchange listings found."
      : "Run the pool updater to discover exchanges.";
    return;
  }
  current.dexes.forEach((dex) => {
    const link = document.createElement("a");
    link.href = safePoolUrl(dex.url);
    link.target = "_blank";
    link.rel = "noopener";
    const mark = document.createElement("span");
    mark.className = `dex-logo ${logoClass(dex.name)}`;
    mark.textContent = logoMark(dex.name);
    const label = document.createElement("span");
    label.textContent = dex.name;
    link.append(mark, label);
    dexes.appendChild(link);
  });
}

function renderPools() {
  const holder = document.getElementById("pools");
  holder.innerHTML = "";
  if (!DATA.pools.length) {
    const empty = document.createElement("p");
    empty.className = "pool-empty";
    empty.textContent = "Run node scripts/update-pools.mjs to discover Rickle pools.";
    holder.appendChild(empty);
    updatePoolAlignment();
    return;
  }

  DATA.pools.forEach((pool) => {
    const link = document.createElement("a");
    link.className = "pool";
    link.href = safePoolUrl(pool.url);
    link.target = "_blank";
    link.rel = "noopener";
    link.title = [
      `${pool.poolId ? "Pool ID" : "Pool"}: ${pool.poolId || pool.pairAddress || "unknown"}`,
      `${pool.factoryType === "singleton-pool-manager" ? "Pool manager" : "Factory"}: ${pool.factoryAddress || `unknown (${pool.factoryStatus || "not resolved"})`}`,
      `Router: ${pool.routerAddress || "unknown (no verified mapping)"}`,
      pool.routerSource ? `Router source: ${pool.routerSource}` : null,
    ].filter(Boolean).join("\n");
    const chain = document.createElement("span");
    chain.className = "pool-chain";
    chain.textContent = pool.chainSymbol || "";
    const pair = document.createElement("div");
    pair.className = "pool-pair";
    pair.textContent = pool.pair;
    const dex = document.createElement("div");
    dex.className = "pool-dex";
    const mark = document.createElement("span");
    mark.className = `dex-logo ${logoClass(pool.dex)}`;
    mark.textContent = logoMark(pool.dex);
    const label = document.createElement("span");
    label.textContent = pool.dex;
    dex.append(mark, label);
    link.append(chain, pair, dex);
    holder.appendChild(link);
  });
  updatePoolAlignment();
}

function updatePoolAlignment() {
  const holder = document.getElementById("pools");
  holder.classList.toggle(
    "is-centered",
    holder.scrollWidth <= holder.clientWidth + 1,
  );
}

document.getElementById("copyBtn").addEventListener("click", async (event) => {
  await navigator.clipboard.writeText(current.contract);
  const button = event.currentTarget;
  button.style.color = "#ff77b7";
  setTimeout(() => {
    button.style.color = "";
  }, 700);
});

document.querySelector(".pool-arrow-left").addEventListener("click", () => {
  document.getElementById("pools").scrollBy({ left: -238, behavior: "smooth" });
});
document.querySelector(".pool-arrow-right").addEventListener("click", () => {
  document.getElementById("pools").scrollBy({ left: 238, behavior: "smooth" });
});

window.addEventListener("resize", updatePoolAlignment);

render();
renderPools();
