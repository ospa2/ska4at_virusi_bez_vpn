// scripts/finalize.mjs
import fs from "node:fs";

const MIN_KEEP = 20;      // при <= 20 живых порога нет; при >= 20 остаётся не меньше этого числа лучших
const MAX_THRESHOLD = 80; // 80 Mbps (= 10 MB/s) при >= 100 живых
const FULL_AT = 100;      // число живых, на котором порог выходит на максимум

function getMinMbps(aliveCount) {
   if (aliveCount <= MIN_KEEP) return 0;
   const ratio = Math.min(1, (aliveCount - MIN_KEEP) / (FULL_AT - MIN_KEEP));
   return Math.round(ratio * MAX_THRESHOLD);
}

function parseCsv(text) {
   const rows = [];
   let row = [];
   let field = "";
   let inQuotes = false;
   for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inQuotes) {
         if (ch === '"') {
            if (text[i + 1] === '"') {
               field += '"';
               i++;
            } else {
               inQuotes = false;
            }
         } else {
            field += ch;
         }
      } else {
         if (ch === '"') inQuotes = true;
         else if (ch === ",") {
            row.push(field);
            field = "";
         } else if (ch === "\r") {
            // skip
         } else if (ch === "\n") {
            row.push(field);
            rows.push(row);
            row = [];
            field = "";
         } else {
            field += ch;
         }
      }
   }
   if (field.length || row.length) {
      row.push(field);
      rows.push(row);
   }
   if (!rows.length) return [];
   const headers = rows[0].map((h) => h.trim().toLowerCase());
   return rows.slice(1).map((cols) => {
      const obj = {};
      headers.forEach((h, idx) => {
         obj[h] = (cols[idx] ?? "").trim();
      });
      return obj;
   });
}

function codeToFlag(code) {
   if (!code || !/^[A-Z]{2}$/i.test(code)) return "";
   const c = code.toUpperCase();
   return String.fromCodePoint(
      0x1f1e6 + c.charCodeAt(0) - 65,
      0x1f1e6 + c.charCodeAt(1) - 65,
   );
}

function isLteRelay(line) {
   if (line.startsWith("vmess://")) {
      try {
         const raw = line.slice(8).split("#")[0].trim();
         const pad = raw + "=".repeat((4 - (raw.length % 4)) % 4);
         const obj = JSON.parse(
            Buffer.from(pad.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"),
         );
         return /LTE|5G|Все операторы/i.test(String(obj.ps || ""));
      } catch {
         return false;
      }
   }
   const idx = line.indexOf("#");
   if (idx === -1) return false;
   let frag = line.slice(idx + 1);
   try {
      frag = decodeURIComponent(frag);
   } catch {}
   return /LTE|5G|Все операторы/i.test(frag);
}

function setRemark(line, newName) {
   if (line.startsWith("vmess://")) {
      try {
         const raw = line.slice(8).split("#")[0].trim();
         const pad = raw + "=".repeat((4 - (raw.length % 4)) % 4);
         const obj = JSON.parse(
            Buffer.from(pad.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"),
         );
         obj.ps = newName;
         return "vmess://" + Buffer.from(JSON.stringify(obj), "utf8").toString("base64");
      } catch {
         return line;
      }
   }
   const hashIdx = line.indexOf("#");
   const base = hashIdx === -1 ? line : line.slice(0, hashIdx);
   return `${base}#${encodeURIComponent(newName)}`;
}

async function lookupExitIps(ips) {
   const map = new Map();
   const unique = [...new Set(ips.filter((x) => x && x.toLowerCase() !== "null"))];
   for (let i = 0; i < unique.length; i += 100) {
      try {
         const ctrl = new AbortController();
         const tid = setTimeout(() => ctrl.abort(), 5000);
         const r = await fetch("http://ip-api.com/batch?fields=status,query,countryCode", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(unique.slice(i, i + 100)),
            signal: ctrl.signal,
         });
         clearTimeout(tid);
         if (r.ok) {
            for (const item of await r.json()) {
               if (item?.status === "success" && item.countryCode) {
                  map.set(item.query, item.countryCode.toUpperCase());
               }
            }
         }
      } catch {}
   }
   return map;
}

async function main() {
   if (!fs.existsSync("results.csv")) {
      fs.writeFileSync("filtered.txt", "", "utf8");
      fs.writeFileSync("filtered_b64.txt", "", "utf8");
      console.log("results.csv не найден — записан пустой список");
      return;
   }

   const rows = parseCsv(fs.readFileSync("results.csv", "utf8"));
   const passed = rows.filter(
      (r) => r.link && r.status?.toLowerCase() === "passed",
   );

   const missingLocIps = passed
      .filter((r) => !/^[A-Z]{2}$/i.test(r.location || ""))
      .map((r) => r.ip);
   const fallbackMap = missingLocIps.length
      ? await lookupExitIps(missingLocIps)
      : new Map();

   const valid = [];
   let droppedExitRu = 0;

   for (const r of passed) {
      const cc = /^[A-Z]{2}$/i.test(r.location || "")
         ? r.location.toUpperCase()
         : fallbackMap.get(r.ip) || "";

      if (cc === "RU") {
         droppedExitRu++;
         continue;
      }

      valid.push({
         link: r.link,
         dl: Number(r.download) || 0,
         delay: Number(r.delay) || 99999,
         flag: codeToFlag(cc) || "🌐",
      });
   }

   // Сортируем от самых быстрых к медленным
   valid.sort((a, b) => b.dl - a.dl || a.delay - b.delay);

   const minMbps = getMinMbps(valid.length);
   let kept = valid.filter((x) => x.dl >= minMbps);
   if (kept.length < MIN_KEEP && valid.length > kept.length) {
      kept = valid.slice(0, Math.min(MIN_KEEP, valid.length));
   }

   const out = kept.map((x) => {
      const label = isLteRelay(x.link) ? `s${x.flag} LTE` : `s${x.flag}`;
      return setRemark(x.link, label);
   });

   const unique = [...new Set(out)];
   const plain = unique.join("\n") + (unique.length ? "\n" : "");
   fs.writeFileSync("filtered.txt", plain, "utf8");
   fs.writeFileSync(
      "filtered_b64.txt",
      plain ? Buffer.from(plain, "utf8").toString("base64") : "",
      "utf8",
   );

   console.log(
      `Живых (не-RU): ${valid.length}, порог: ${minMbps} Mbps, отсеяно RU (выход): ${droppedExitRu}, итого в подписке: ${unique.length}`,
   );
}

main().catch((err) => {
   console.error(err);
   process.exit(1);
});