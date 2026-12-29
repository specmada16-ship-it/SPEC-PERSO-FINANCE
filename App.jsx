import { useState, useEffect, useMemo, useRef } from "react";
import { cloudEnabled, supabase, syncAll, addTombstones, queueProfileDelete, resetSyncState, isShared, createInvite, formatCode, joinWithCode, listMembers, removeMember } from "./sync.js";
import { applyIncome, txEffect, balAfterDelete, recalcPure, splitPayment, debtsOf } from "./syncCore.js";

// ─── RESPONSIVE HOOK ──────────────────────────────────────────────────────────
function useIsDesktop() {
  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth >= 900 : false
  );
  useEffect(() => {
    const onResize = () => setIsDesktop(window.innerWidth >= 900);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return isDesktop;
}

const DARK_THEME  = { bg:"#020303", card:"#060E08", card2:"#0A1A0C", border:"#122416", text:"#E8FFD4", accent:"#B4FF00", accentD:"#A6FF1A", green:"#5FD34A", sub:"#3A6040", muted:"#080F09", accentText:"#B4FF00", accentBtn:"#020303", chipBg:"#B4FF00", chipText:"#020303", danger:"#F87171", warn:"#FBBF24", greenText:"#5FD34A", isDark:true };
// Light: accent only on CTA buttons/borders, accentText for readable colored labels (#2D6A00 = AAA contrast on white)
const LIGHT_THEME = { bg:"#F2F2ED", card:"#FFFFFF", card2:"#EBEBEB", border:"#DDDDD6", text:"#141411", accent:"#C4F013", accentD:"#B8E800", green:"#C4F013", sub:"#62625D", muted:"#E8E8E0", accentText:"#141411", accentBtn:"#141411", chipBg:"#0A0A0A", chipText:"#C4F013", danger:"#B91C1C", warn:"#92400E", greenText:"#2F7A18", isDark:false };
// Light theme — strictly Krew palette: #F2F2ED #FFFFFF #C4F013 #141411 #030302
// accent ONLY as background — text on accent always #141411 (black)
// T is a mutable reference updated at runtime — components read T directly
let T = DARK_THEME;
const THEME_KEY = "sf_theme";
// ─── SEUILS ───────────────────────────────────────────────────────────────────
// envTextColor: neon colors unreadable on white — in light mode return #141411 (black)
function envTextColor(hexColor) {
  if (!T.isDark && typeof hexColor === "string" && /^#[0-9a-fA-F]{6}$/.test(hexColor)) {
    // Mode clair : on fonce toute couleur trop claire pour rester lisible sur fond blanc
    const ch = [1,3,5].map(i => parseInt(hexColor.slice(i,i+2),16)/255).map(v => v<=0.03928?v/12.92:Math.pow((v+0.055)/1.055,2.4));
    const lum = 0.2126*ch[0]+0.7152*ch[1]+0.0722*ch[2];
    if (lum > 0.16) {
      const k = lum > 0.5 ? 0.12 : 0.5; // néons / jaunes : presque noir ; couleurs moyennes : assombries
      const d = [1,3,5].map(i => Math.round(parseInt(hexColor.slice(i,i+2),16)*k).toString(16).padStart(2,"0")).join("");
      return "#"+d;
    }
  }
  return hexColor;
}
const SEUILS_KEY = "seuils";
const SEUILS_PRESETS = [
  { id:"simple",  label:"Vie simple",  desc:"Peu de charges fixes — célibataire, pas de loyer, peu d'abonnements",  emoji:"", alerte:35000,  blocage:15000 },
  { id:"active",  label:"Vie active",  desc:"Charges moyennes — foyer 2 personnes, loyer, quelques abonnements",     emoji:"", alerte:60000,  blocage:25000 },
  { id:"chargee", label:"Vie chargée", desc:"Beaucoup de charges — famille, enfants, loyer + abonnements importants", emoji:"", alerte:100000, blocage:50000 },
  { id:"custom",  label:"Personnalisé", desc:"Définis tes propres seuils selon ta situation",                         emoji:"", alerte:null,   blocage:null  },
];
// Runtime SEUILS — overridden per-profile in App component
let SEUILS = { alerte:60000, blocage:25000 };

const CURRENCIES = [
  { code:"Ar",   label:"Ariary — Madagascar (Ar)",         symbol:"Ar" },
  { code:"XOF",  label:"Franc CFA UEMOA — Afrique de l'Ouest (XOF)", symbol:"XOF" },
  { code:"XAF",  label:"Franc CFA CEMAC — Afrique Centrale (XAF)",   symbol:"XAF" },
  { code:"EUR",  label:"Euro — La Réunion / Mayotte (€)",  symbol:"€" },
  { code:"MUR",  label:"Roupie mauricienne — Maurice (Rs)", symbol:"Rs" },
  { code:"KMF",  label:"Franc comorien — Comores (KMF)",  symbol:"KMF" },
  { code:"DJF",  label:"Franc djiboutien — Djibouti (Fdj)", symbol:"Fdj" },
  { code:"SCR",  label:"Roupie seychelloise — Seychelles (SR)", symbol:"SR" },
  { code:"USD",  label:"Dollar US ($)",                        symbol:"$" },
];

// fmt is now a closure — call makeFmt(currency) to get a formatter
const makeFmt = (cur) => (n) => new Intl.NumberFormat("fr-FR").format(Math.round(n||0))+" "+cur;

const DEFAULT_ENVELOPES = [
  { id:"survie",       label:"Survie",       color:"#F87171", bg:"#1A0808" },
  { id:"tresorerie",   label:"Trésorerie",   color:"#B4FF00", bg:"#141005", system:true },
  { id:"operationnel", label:"Opérationnel", color:"#34D399", bg:"#061510" },
  { id:"differable",   label:"Différable",   color:"#94A3B8", bg:"#0A0D12" },
  { id:"donation",     label:"Donation",     color:"#F59E0B", bg:"#1A0F00" },
];
const DEFAULT_SUBCATS = [
  { id:"repas",label:"Repas",envelopeId:"survie" },
  { id:"transport",label:"Transport",envelopeId:"survie" },
  { id:"eau",label:"Eau",envelopeId:"survie" },
  { id:"elec",label:"Électricité",envelopeId:"survie" },
  { id:"hygiene",label:"Hygiène",envelopeId:"survie" },
  { id:"tel",label:"Téléphone",envelopeId:"survie" },
  { id:"medic",label:"Médicament",envelopeId:"survie" },
  { id:"loyer_dep",label:"Loyer",envelopeId:"survie" },
  { id:"data",label:"Data",envelopeId:"operationnel" },
  { id:"deplacement",label:"Déplacement client",envelopeId:"operationnel" },
  { id:"impression",label:"Impression",envelopeId:"operationnel" },
  { id:"materiel",label:"Matériel",envelopeId:"operationnel" },
  { id:"repas_pro",label:"Repas session",envelopeId:"operationnel" },
  { id:"fournitures",label:"Fournitures",envelopeId:"operationnel" },
  { id:"sortie",label:"Sortie",envelopeId:"differable" },
  { id:"loisirs",label:"Loisirs",envelopeId:"differable" },
  { id:"vetements",label:"Vêtements",envelopeId:"differable" },
  { id:"cadeaux",label:"Cadeaux",envelopeId:"differable" },
  { id:"autre_dif",label:"Autre",envelopeId:"differable" },
  { id:"dime",label:"Dîme",envelopeId:"donation" },
  { id:"don_ponctuel",label:"Don ponctuel",envelopeId:"donation" },
  { id:"aide_famille",label:"Aide famille",envelopeId:"donation" },
];
const DEFAULT_INCOME_RULES = {
  loyer:      { label:"Loyer",        icon:"home", color:"#B4FF00", split:{ survie:60,tresorerie:20,operationnel:10,differable:0,donation:10 } },
  prestation: { label:"Prestation",   icon:"mic", color:"#A78BFA", split:{ survie:0,tresorerie:45,operationnel:30,differable:15,donation:10 } },
  autre:      { label:"Autre revenu", icon:"cash", color:"#F472B6", split:{ survie:0,tresorerie:45,operationnel:30,differable:15,donation:10 } },
};
const RECUR_OPTIONS = [
  { id:"none",label:"Aucun" },{ id:"weekly",label:"Chaque semaine" },
  { id:"monthly",label:"Chaque mois" },{ id:"yearly",label:"Chaque année" },
];

// ─── SHARED NAV ITEMS (used by both mobile bottom nav and desktop sidebar) ────
const NAV_ITEMS = [
  {id:"home", label:"Accueil", svg:(c)=>(
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/>
      <rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>
    </svg>
  )},
  {id:"history", label:"Historique", svg:(c)=>(
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 8v4l3 3"/><circle cx="12" cy="12" r="9"/>
    </svg>
  )},
  {id:"add", label:"Ajouter", big:true},
  {id:"recurring", label:"Récurrents", svg:(c)=>(
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M17 1l4 4-4 4"/><path d="M3 11V9a4 4 0 014-4h14"/><path d="M7 23l-4-4 4-4"/><path d="M21 13v2a4 4 0 01-4 4H3"/>
    </svg>
  )},
  {id:"categories", label:"Catégories", svg:(c)=>(
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 6h16M4 12h10M4 18h6"/>
    </svg>
  )},
];

// ─── BIBLIOTHÈQUE D'ICÔNES (remplace tous les emoji) ─────────────────────────
const ICON_PATHS = {
  cash:      <><rect x="2.5" y="6" width="19" height="12" rx="2"/><circle cx="12" cy="12" r="2.6"/></>,
  home:      <><path d="M3 11l9-8 9 8"/><path d="M5 10v10h14V10"/><path d="M10 20v-6h4v6"/></>,
  mic:       <><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0014 0"/><path d="M12 18v3"/></>,
  box:       <><path d="M3 7l9-4 9 4v10l-9 4-9-4V7z"/><path d="M3 7l9 4 9-4"/><path d="M12 11v10"/></>,
  music:     <><path d="M9 18V5l11-2v13"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="16" r="2.5"/></>,
  camera:    <><path d="M3 8h4l2-3h6l2 3h4v11H3V8z"/><circle cx="12" cy="13" r="3.5"/></>,
  monitor:   <><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></>,
  pen:       <><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4L16.5 3.5z"/></>,
  film:      <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4"/></>,
  phone:     <><rect x="7" y="2" width="10" height="20" rx="2"/><path d="M11 18h2"/></>,
  wrench:    <path d="M14.7 6.3a1 1 0 000 1.4l1.6 1.6a1 1 0 001.4 0l3.77-3.77a6 6 0 01-7.94 7.94l-6.91 6.91a2.12 2.12 0 01-3-3l6.91-6.91a6 6 0 017.94-7.94l-3.76 3.76z"/>,
  bank:      <><path d="M3 10l9-6 9 6"/><path d="M5 10v8M9 10v8M15 10v8M19 10v8"/><path d="M3 20h18"/></>,
  target:    <><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/></>,
  briefcase: <><rect x="3" y="7" width="18" height="13" rx="2"/><path d="M9 7V5a1 1 0 011-1h4a1 1 0 011 1v2"/><path d="M3 13h18"/></>,
  globe:     <><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 010 18M12 3a14 14 0 000 18"/></>,
  alert:     <><path d="M12 3l10 18H2L12 3z"/><path d="M12 10v5M12 18h.01"/></>,
  siren:     <><path d="M7 18v-6a5 5 0 0110 0v6"/><path d="M5 18h14v3H5z"/><path d="M12 2v2M4 6l1.5 1.5M20 6l-1.5 1.5"/></>,
  cloud:     <path d="M7 18a4.5 4.5 0 010-9 6 6 0 0111.5 1.5A3.8 3.8 0 0118 18H7z"/>,
  users:     <><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0113 0"/><circle cx="17" cy="9" r="2.5"/><path d="M17 14a5 5 0 014.5 6"/></>,
  key:       <><circle cx="8" cy="15" r="4"/><path d="M11 12l9-9M16 7l3 3"/></>,
  lock:      <><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 018 0v4"/></>,
  gear:      <><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1L7 17M17 7l2.1-2.1"/></>,
  repeat:    <><path d="M17 1l4 4-4 4"/><path d="M3 11V9a4 4 0 014-4h14"/><path d="M7 23l-4-4 4-4"/><path d="M21 13v2a4 4 0 01-4 4H3"/></>,
  note:      <><path d="M5 3h10l4 4v14H5V3z"/><path d="M14 3v5h5M8 13h8M8 17h6"/></>,
  card:      <><rect x="2.5" y="5" width="19" height="14" rx="2"/><path d="M2.5 10h19M6 15h4"/></>,
  check:     <path d="M5 12.5l4.5 4.5L19 7"/>,
  archive:   <><rect x="3" y="4" width="18" height="5" rx="1"/><path d="M5 9v10h14V9"/><path d="M10 13h4"/></>,
  undo:      <><path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 010 12h-3"/></>,
};
// Anciennes icônes enregistrées sous forme d'emoji (données existantes) → nouvelles icônes
const LEGACY_ICON = { "💰":"cash","💵":"cash","🏠":"home","🎙":"mic","📦":"box","🎵":"music","📷":"camera","🖥":"monitor","✍":"pen","🎬":"film","📱":"phone","🔧":"wrench","🏦":"bank","🎯":"target","💼":"briefcase","🌐":"globe" };
const PICKER_ICONS = ["cash","home","mic","box","music","camera","monitor","pen","film","phone","wrench","bank","target","briefcase","globe"];
function Ic({ n, size=18, color }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color||"currentColor"} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{flexShrink:0,verticalAlign:"middle"}}>
      {ICON_PATHS[n]||ICON_PATHS.target}
    </svg>
  );
}
// Icône stockée dans les données : nom d'icône, ou ancien emoji converti
function Glyph({ v, size=18, color }) {
  const key = ICON_PATHS[v] ? v : (LEGACY_ICON[String(v||"").replace(/\uFE0F/g,"")]||"target");
  return <Ic n={key} size={size} color={color}/>;
}
// Texte précédé d'une icône
function IcText({ n, size=16, gap=6, color, children }) {
  return <span style={{display:"inline-flex",alignItems:"center",gap}}><Ic n={n} size={size} color={color}/>{children}</span>;
}
// Petit point de couleur (zones alerte / blocage)
function Dot({ c, size=9 }) {
  return <span style={{display:"inline-block",width:size,height:size,borderRadius:"50%",background:c,flexShrink:0,verticalAlign:"middle"}}/>;
}
// Retire les emoji d'un texte déjà enregistré (anciennes transactions)
const noEmoji = (t) => typeof t==="string" ? t.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\uFE0F\u200D]/gu,"").replace(/\s{2,}/g," ").trim() : t;
// Sélecteur d'icône (types de revenu, sinking funds)
function IconPicker({ value, onChange }) {
  const cur = ICON_PATHS[value] ? value : (LEGACY_ICON[String(value||"").replace(/\uFE0F/g,"")]||"target");
  return (
    <div style={{display:"flex",gap:6,flexWrap:"wrap"}}>
      {PICKER_ICONS.map(ic=>(
        <button key={ic} type="button" onClick={()=>onChange(ic)} aria-label={ic}
          style={{width:36,height:36,borderRadius:9,border:`1.5px solid ${cur===ic?"#B4FF00":T.border}`,background:cur===ic?T.accent+"18":T.bg,color:cur===ic?T.accentText:T.sub,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",padding:0}}>
          <Ic n={ic} size={18}/>
        </button>
      ))}
    </div>
  );
}

// ─── ICÔNES D'ACTION (suppression / modification) — même style fin que la navigation ───
function IconTrash({ size=18, color="currentColor" }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v5M14 11v5"/>
    </svg>
  );
}
function IconEdit({ size=18, color="currentColor" }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4L16.5 3.5z"/>
    </svg>
  );
}
// Petit bouton carré (kind = "edit" | "delete")
function IconBtn({ kind, onClick, label }) {
  const danger = kind === "delete";
  return (
    <button onClick={onClick} aria-label={label} title={label}
      style={{width:30,height:30,borderRadius:9,border:`1px solid ${danger?"#F8717150":T.border}`,background:"none",display:"flex",alignItems:"center",justifyContent:"center",cursor:"pointer",padding:0,flexShrink:0}}>
      {danger?<IconTrash size={16} color={T.danger}/>:<IconEdit size={16} color={T.sub}/>}
    </button>
  );
}

let fmt = makeFmt("Ar"); // default, overridden per-profile at runtime
const fmtD = iso => new Date(iso).toLocaleDateString("fr-FR",{weekday:"short",day:"numeric",month:"short"});
const uid  = () => Math.random().toString(36).slice(2,8);
const load = (k,d) => { try{ const v=localStorage.getItem(k); return v?JSON.parse(v):d; }catch{ return d; } };
const save = (k,v) => { try{ localStorage.setItem(k,JSON.stringify(v)); }catch{} };

// ─── PIN LOCK ─────────────────────────────────────────────────────────────────
// Chaque utilisateur crée son propre code au premier lancement.
// Aucun code par défaut — si aucun code n'est stocké, on affiche l'écran de création.
const PIN_KEY = "sf_pin";
const UNLOCKED_KEY = "sf_unlocked";

// ─── LICENCE ──────────────────────────────────────────────────────────────────
// Codes valides — ajoute ici les codes générés sur Gumroad après chaque vente.
// Format libre : 8-12 caractères alphanumériques, ex: "SF-A1B2C3D4"
// L'utilisateur entre son code une fois → débloqué définitivement sur cet appareil.
const VALID_LICENSES = [
  "SF-DEMO2024",   // ← code de démo / test
  // Ajoute ici les codes Gumroad au fur et à mesure des ventes
];
const LICENSE_KEY = "sf_licensed";

function LicenseScreen({ onUnlock }) {
  const [input, setInput]   = useState("");
  const [error, setError]   = useState("");
  const [success, setSuccess] = useState(false);

  function check() {
    const code = input.trim().toUpperCase();
    if (!code) return;
    if (VALID_LICENSES.map(c=>c.toUpperCase()).includes(code)) {
      save(LICENSE_KEY, true);
      setSuccess(true);
      setTimeout(onUnlock, 900);
    } else {
      setError("Code invalide. Vérifie ton email de confirmation Gumroad.");
      setTimeout(() => setError(""), 3000);
    }
  }

  return (
    <div style={{position:"fixed",inset:0,background:"#020303",zIndex:2000,display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",padding:28,fontFamily:"'Space Grotesk','Inter',-apple-system,sans-serif"}}>
      <div style={{width:"100%",maxWidth:380,display:"flex",flexDirection:"column",alignItems:"center"}}>
        <div style={{width:64,height:64,borderRadius:18,overflow:"hidden",marginBottom:28}}><img src="/icon-192.png" alt="Kajy" style={{width:"100%",height:"100%",objectFit:"cover"}}/></div>

        {success ? (
          <>
            <div style={{marginBottom:12,color:"#5FD34A"}}><Ic n="check" size={44}/></div>
            <div style={{fontSize:18,fontWeight:800,color:T.accentText}}>Accès débloqué !</div>
          </>
        ) : (
          <>
            <div style={{fontSize:19,fontWeight:800,color:"#E8FFD4",marginBottom:6,textAlign:"center"}}>Bienvenue sur Kajy</div>
            <div style={{fontSize:13,color:"#3A6040",marginBottom:8,textAlign:"center"}}>Entre ton code de licence pour accéder à l'app.</div>
            <div style={{fontSize:12,color:"#1E3D22",marginBottom:28,textAlign:"center"}}>
              Tu peux obtenir un code en contactant le vendeur via WhatsApp.
            </div>

            <input
              value={input}
              onChange={e=>setInput(e.target.value)}
              onKeyDown={e=>e.key==="Enter"&&check()}
              placeholder="Ex : SF-A1B2C3D4"
              autoCapitalize="characters"
              style={{width:"100%",padding:"14px 16px",borderRadius:12,border:`1.5px solid ${error?"#F87171":"#1E3D22"}`,background:T.card,color:"#E8FFD4",fontSize:16,fontWeight:700,outline:"none",textAlign:"center",letterSpacing:2,marginBottom:12,boxSizing:"border-box"}}
            />

            {error && (
              <div style={{fontSize:12,color:T.danger,marginBottom:12,textAlign:"center"}}>{error}</div>
            )}

            <button onClick={check} style={{width:"100%",padding:"14px 0",borderRadius:12,border:"none",background:"#B4FF00",color:"#020303",fontSize:15,fontWeight:800,cursor:"pointer",marginBottom:20}}>
              Déverrouiller →
            </button>

            <div style={{fontSize:11,color:"#122416",textAlign:"center",lineHeight:1.6}}>
              Code reçu après confirmation du paiement.<br/>
              Problème ? Contacte-nous via WhatsApp.
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function LockScreen({ onUnlock }) {
  const hasPin = !!load(PIN_KEY, null);
  // mode: "create" (no pin yet) | "confirm" (confirming new pin) | "enter" (pin exists)
  const [mode, setMode]   = useState(hasPin ? "enter" : "create");
  const [input, setInput] = useState("");
  const [newPin, setNewPin] = useState("");
  const [error, setError] = useState(false);

  function press(d) {
    if (input.length >= 4) return;
    setError(false);
    const next = input + d;
    setInput(next);
    if (next.length === 4) setTimeout(() => handleComplete(next), 150);
  }
  function del() { setInput(i => i.slice(0, -1)); setError(false); }

  function handleComplete(code) {
    if (mode === "create") {
      setNewPin(code);
      setInput("");
      setMode("confirm");
      return;
    }
    if (mode === "confirm") {
      if (code === newPin) {
        save(PIN_KEY, code);
        save(UNLOCKED_KEY, true);
        onUnlock();
      } else {
        setError(true);
        setTimeout(() => { setInput(""); setError(false); setMode("create"); setNewPin(""); }, 600);
      }
      return;
    }
    if (mode === "enter") {
      const stored = load(PIN_KEY, null);
      if (code === stored) {
        save(UNLOCKED_KEY, true);
        onUnlock();
      } else {
        setError(true);
        setTimeout(() => { setInput(""); setError(false); }, 500);
      }
    }
  }

  const title = mode === "create"  ? "Crée ton code PIN"
              : mode === "confirm" ? "Confirme ton code"
              : "Ton code PIN";
  const sub   = mode === "create"  ? "Ce code protège l'accès à ton app."
              : mode === "confirm" ? "Entre à nouveau le même code."
              : "Entre ton code pour continuer.";

  // PIN screen respects current theme
  const dotActive   = error ? "#F87171" : T.accent;
  const dotBorder   = error ? "#F87171" : T.border;
  const btnBg       = T.isDark ? "#0D1A10" : "#FFFFFF";
  const btnBorder   = T.isDark ? T.border : "#E0E8D8";
  const btnColor    = T.text;
  const btnShadow   = T.isDark ? "none" : "0 1px 4px rgba(0,0,0,0.08)";

  return (
    <div style={{position:"fixed",inset:0,background:T.bg,zIndex:1000,display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",padding:24,fontFamily:"'Space Grotesk','Inter',-apple-system,sans-serif"}}>
      <div style={{width:64,height:64,borderRadius:18,overflow:"hidden",marginBottom:24}}><img src="/icon-192.png" alt="Kajy" style={{width:"100%",height:"100%",objectFit:"cover"}}/></div>
      <div style={{fontSize:19,fontWeight:800,color:T.text,marginBottom:6}}>{title}</div>
      <div style={{fontSize:13,color:T.sub,marginBottom:32}}>{sub}</div>

      <div style={{display:"flex",gap:14,marginBottom:40}}>
        {[0,1,2,3].map(i=>(
          <div key={i} style={{
            width:16,height:16,borderRadius:"50%",
            background: i<input.length ? dotActive : "transparent",
            border:`2px solid ${i<input.length ? dotActive : dotBorder}`,
            transition:"all .15s",
          }}/>
        ))}
      </div>

      <div style={{display:"grid",gridTemplateColumns:"repeat(3,1fr)",gap:14,width:260}}>
        {["1","2","3","4","5","6","7","8","9","","0","del"].map((k,i)=>{
          if (k === "") return <div key={i}/>;
          if (k === "del") return (
            <button key={i} onClick={del} style={{height:64,borderRadius:"50%",border:"none",background:"none",color:T.sub,fontSize:14,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center"}}>
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke={T.sub} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 4H8l-7 8 7 8h13a2 2 0 002-2V6a2 2 0 00-2-2z"/><line x1="18" y1="9" x2="12" y2="15"/><line x1="12" y1="9" x2="18" y2="15"/>
              </svg>
            </button>
          );
          return (
            <button key={i} onClick={()=>press(k)} style={{height:64,width:64,borderRadius:"50%",border:`1px solid ${btnBorder}`,background:btnBg,color:btnColor,fontSize:24,fontWeight:600,cursor:"pointer",boxShadow:btnShadow,margin:"0 auto"}}>{k}</button>
          );
        })}
      </div>
    </div>
  );
}

function ChangePinScreen({ onClose }) {
  const [step, setStep] = useState("current"); // "current" | "new" | "confirm" | "done"
  const [input, setInput] = useState("");
  const [newPin, setNewPin] = useState("");
  const [error, setError] = useState(false);

  function press(d) {
    if (input.length >= 4) return;
    setError(false);
    const next = input + d;
    setInput(next);
    if (next.length === 4) setTimeout(() => handleComplete(next), 150);
  }
  function del() { setInput(i => i.slice(0, -1)); setError(false); }

  function handleComplete(code) {
    const stored = load(PIN_KEY, null);
    if (step === "current") {
      if (code === stored) { setInput(""); setStep("new"); }
      else { setError(true); setTimeout(()=>{ setInput(""); setError(false); }, 500); }
      return;
    }
    if (step === "new") {
      setNewPin(code);
      setInput("");
      setStep("confirm");
      return;
    }
    if (step === "confirm") {
      if (code === newPin) {
        save(PIN_KEY, code);
        setStep("done");
        setTimeout(onClose, 1000);
      } else {
        setError(true);
        setTimeout(()=>{ setInput(""); setStep("new"); setNewPin(""); setError(false); }, 700);
      }
    }
  }

  const titles = { current:"Code actuel", new:"Nouveau code", confirm:"Confirmer", done:"✓ Code mis à jour" };

  return (
    <div style={{display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",height:"100%",padding:24,fontFamily:"'Space Grotesk','Inter',-apple-system,sans-serif"}}>
      <button onClick={onClose} style={{position:"absolute",top:24,right:24,background:"none",border:"none",color:"#3A6040",fontSize:24,cursor:"pointer"}}>×</button>
      <div style={{fontSize:19,fontWeight:800,color:"#E8FFD4",marginBottom:32}}>{titles[step]}</div>
      {step!=="done" && (
        <>
          <div style={{display:"flex",gap:14,marginBottom:40}}>
            {[0,1,2,3].map(i=>(
              <div key={i} style={{width:16,height:16,borderRadius:"50%",background:i<input.length?(error?"#F87171":"#B4FF00"):"transparent",border:`2px solid ${error?"#F87171":i<input.length?"#B4FF00":"#1E3D22"}`}}/>
            ))}
          </div>
          <div style={{display:"grid",gridTemplateColumns:"repeat(3,1fr)",gap:18,width:260}}>
            {["1","2","3","4","5","6","7","8","9","","0","del"].map((k,i)=>{
              if (k === "") return <div key={i}/>;
              if (k === "del") return (
                <button key={i} onClick={del} style={{height:64,borderRadius:"50%",border:"none",background:"none",color:"#E8FFD4",fontSize:14,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center"}}>
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#E8FFD4" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M21 4H8l-7 8 7 8h13a2 2 0 002-2V6a2 2 0 00-2-2z"/><line x1="18" y1="9" x2="12" y2="15"/><line x1="12" y1="9" x2="18" y2="15"/>
                  </svg>
                </button>
              );
              return <button key={i} onClick={()=>press(k)} style={{height:64,width:64,borderRadius:"50%",border:`1px solid ${T.border}`,background:T.card,color:"#E8FFD4",fontSize:24,fontWeight:600,cursor:"pointer"}}>{k}</button>;
            })}
          </div>
        </>
      )}
    </div>
  );
}

// ─── PROFILE UTILS ────────────────────────────────────────────────────────────
const pload = (pid,k,d) => load(`p_${pid}_${k}`,d);
const psave = (pid,k,v) => save(`p_${pid}_${k}`,v);

function makeDefaultProfile(name) {
  const id = uid();
  return { id, name };
}

const DEFAULT_PROFILES = [{ id:"default", name:"Perso" }];

// ─── LINE CHART ───────────────────────────────────────────────────────────────
function LineChart({ txs, filter, offset, onOffsetChange }) {
  const [tooltip, setTooltip] = useState(null);
  const svgRef = useRef(null);

  const { points, periodLabel } = useMemo(()=>{
    if(!txs.length) return { points:[], periodLabel:"" };
    const now = new Date();
    let start, end, label;
    if(filter==="week") {
      const day=now.getDay();
      const mon=new Date(now); mon.setDate(now.getDate()-(day===0?6:day-1)); mon.setHours(0,0,0,0);
      start=new Date(mon); start.setDate(mon.getDate()+offset*7);
      end=new Date(start); end.setDate(start.getDate()+6); end.setHours(23,59,59,999);
      label=`${start.toLocaleDateString("fr-FR",{day:"numeric",month:"short"})} – ${end.toLocaleDateString("fr-FR",{day:"numeric",month:"short"})}`;
    } else if(filter==="month") {
      const base=new Date(now.getFullYear(), now.getMonth()+offset, 1);
      start=base; end=new Date(base.getFullYear(),base.getMonth()+1,0,23,59,59,999);
      label=start.toLocaleDateString("fr-FR",{month:"long",year:"numeric"});
    } else {
      const y=now.getFullYear()+offset;
      start=new Date(y,0,1); end=new Date(y,11,31,23,59,59,999);
      label=String(y);
    }
    let baseBal=0;
    for(const t of txs){ const d=new Date(t.date); if(d<start) baseBal+=t.type==="income"?t.amount:-t.amount; }
    const pts=[], cursor=new Date(start); let running=baseBal;
    const endCap=end>now?now:end;
    while(cursor<=endCap){
      const ds=cursor.toDateString();
      for(const t of txs.filter(t=>new Date(t.date).toDateString()===ds)) running+=t.type==="income"?t.amount:-t.amount;
      const lbl=filter==="year"?cursor.toLocaleDateString("fr-FR",{month:"short"}):cursor.toLocaleDateString("fr-FR",{day:"numeric",month:"short"});
      pts.push({date:new Date(cursor),bal:running,label:lbl});
      cursor.setDate(cursor.getDate()+1);
    }
    if(filter==="year"){
      const mo=[]; let lm=-1;
      for(const p of pts){const m=p.date.getMonth();if(m!==lm){mo.push({...p});lm=m;}else mo[mo.length-1]={...p};}
      return {points:mo,periodLabel:label};
    }
    return {points:pts,periodLabel:label};
  },[txs,filter,offset]);

  const W=340,H=110,P=12;
  const toX=i=>P+(i/(Math.max(points.length-1,1)))*(W-P*2);
  const vals=points.map(p=>p.bal);
  const mn=Math.min(...(vals.length?vals:[0])), mx=Math.max(...(vals.length?vals:[0])), range=mx-mn||1;
  const toY=v=>H-P-((v-mn)/range)*(H-P*2);

  function smoothPath(pts){
    if(!pts.length) return "";
    if(pts.length===1) return `M${toX(0)},${toY(pts[0].bal)}`;
    let d=`M${toX(0)},${toY(pts[0].bal)}`;
    for(let i=1;i<pts.length;i++){
      const x0=toX(i-1),y0=toY(pts[i-1].bal),x1=toX(i),y1=toY(pts[i].bal),cx=(x0+x1)/2;
      d+=` C${cx},${y0} ${cx},${y1} ${x1},${y1}`;
    }
    return d;
  }

  const pathD=smoothPath(points);
  const areaD=points.length>1?pathD+` L${toX(points.length-1)},${H} L${toX(0)},${H} Z`:"";
  const chartStroke=T.isDark?T.accentText:T.accent;
  const chartLabel=T.isDark?T.sub:"#A8A8A2";
  const step=Math.max(1,Math.ceil(points.length/5));

  function handleInteract(e){
    if(!svgRef.current||!points.length) return;
    e.preventDefault();
    const rect=svgRef.current.getBoundingClientRect();
    const cx=e.touches?e.touches[0].clientX:e.clientX;
    const relX=(cx-rect.left)*(W/rect.width);
    let closest=0,minD=Infinity;
    points.forEach((p,i)=>{const d=Math.abs(toX(i)-relX);if(d<minD){minD=d;closest=i;}});
    const p=points[closest];
    if(p) setTooltip({x:toX(closest),y:toY(p.bal),label:p.label,bal:p.bal});
  }

  const isFuture=offset>=0;

  return (
    <div>
      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:6,paddingX:4}}>
        <button onClick={()=>onOffsetChange(offset-1)} style={{background:"none",border:"none",color:chartLabel,fontSize:18,cursor:"pointer",padding:"0 4px",lineHeight:1}}>‹</button>
        <div style={{fontSize:11,color:chartLabel,fontWeight:600,textAlign:"center"}}>{periodLabel}</div>
        <button onClick={()=>onOffsetChange(Math.min(offset+1,0))} style={{background:"none",border:"none",color:offset>=0?T.border:chartLabel,fontSize:18,cursor:offset>=0?"not-allowed":"pointer",padding:"0 4px",lineHeight:1}}>›</button>
      </div>
      {!points.length?(
        <div style={{textAlign:"center",color:chartLabel,fontSize:13,padding:"20px 0"}}>Pas de données pour cette période</div>
      ):(
        <div style={{position:"relative",userSelect:"none"}}
          onTouchStart={handleInteract} onTouchMove={handleInteract}
          onTouchEnd={()=>setTimeout(()=>setTooltip(null),1800)}
          onMouseMove={handleInteract} onMouseLeave={()=>setTooltip(null)}>
          <svg ref={svgRef} width="100%" viewBox={`0 0 ${W} ${H+20}`} style={{display:"block",overflow:"visible"}}>
            <defs>
              <linearGradient id="cg" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={chartStroke} stopOpacity="0.4"/>
                <stop offset="100%" stopColor={chartStroke} stopOpacity="0.02"/>
              </linearGradient>
            </defs>
            {areaD&&<path d={areaD} fill="url(#cg)"/>}
            {pathD&&<path d={pathD} fill="none" stroke={chartStroke} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"/>}
            {points.filter((_,i)=>i%step===0||i===points.length-1).map((p,_,arr,i=points.indexOf(p))=>(
              <text key={i} x={toX(i)} y={H+15} textAnchor="middle" fontSize="7.5" fill={chartLabel}>{p.label}</text>
            ))}
            {tooltip&&(
              <>
                <line x1={tooltip.x} y1={P} x2={tooltip.x} y2={H} stroke={chartStroke} strokeWidth="1" strokeDasharray="3,2" opacity="0.6"/>
                <circle cx={tooltip.x} cy={tooltip.y} r="4" fill={chartStroke} stroke={T.isDark?"#020303":"#fff"} strokeWidth="2"/>
                <g transform={`translate(${Math.min(Math.max(tooltip.x-52,2),W-106)},${Math.max(tooltip.y-42,2)})`}>
                  <rect width="104" height="30" rx="6" fill={T.isDark?"#0D1A0D":"#141411"} opacity="0.93"/>
                  <text x="8" y="12" fontSize="8" fill={T.isDark?T.sub:"#888884"}>{tooltip.label}</text>
                  <text x="8" y="24" fontSize="11" fontWeight="700" fill={T.isDark?T.accentText:T.accent}>{fmt(tooltip.bal)}</text>
                </g>
              </>
            )}
          </svg>
        </div>
      )}
    </div>
  );
}

// ─── ENVELOPE PROGRESS BAR ────────────────────────────────────────────────────
function EnvBar({ env, balance, maxBalance }) {
  const pct = maxBalance > 0 ? Math.min(100, Math.round((balance / maxBalance) * 100)) : 0;
  const barColor = pct > 50 ? env.color : pct > 20 ? T.accent : "#F87171";
  return (
    <div style={{display:"flex",alignItems:"center",gap:14,padding:"14px 16px"}}>
      <div style={{width:42,height:42,borderRadius:13,background:env.bg,display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}>
        <div style={{width:14,height:14,borderRadius:"50%",background:env.color}}/>
      </div>
      <div style={{flex:1,minWidth:0}}>
        <div style={{display:"flex",justifyContent:"space-between",marginBottom:5}}>
          <span style={{fontSize:14,fontWeight:600,color:T.text}}>{env.label}</span>
          <span style={{fontSize:13,fontWeight:800,color:envTextColor(env.color)}}>{fmt(balance)}</span>
        </div>
        <div style={{height:5,background:T.muted,borderRadius:4,overflow:"hidden"}}>
          <div style={{height:"100%",width:pct+"%",background:barColor,borderRadius:4,transition:"width .4s ease"}}/>
        </div>
        <div style={{fontSize:10,color:T.sub,marginTop:3}}>{pct}% restant</div>
      </div>
    </div>
  );
}

// ─── SWIPE DELETE HOOK ────────────────────────────────────────────────────────
function useSwipeDelete(onDelete, snap) {
  const [swipeX, setSwipeX] = useState(0);
  const [swiping, setSwiping] = useState(false);
  const startX = useRef(0);
  const startY = useRef(0);
  const isHoriz = useRef(false);
  const OPEN_SNAP = snap || 72;
  const OPEN_THRESHOLD = Math.min(50, OPEN_SNAP*0.7);

  function onTouchStart(e) {
    startX.current = e.touches[0].clientX;
    startY.current = e.touches[0].clientY;
    isHoriz.current = false;
    setSwiping(true);
  }
  function onTouchMove(e) {
    const dx = e.touches[0].clientX - startX.current;
    const dy = e.touches[0].clientY - startY.current;
    if (!isHoriz.current) {
      if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 6) isHoriz.current = true;
      else if (Math.abs(dy) > 8) { setSwiping(false); return; }
    }
    if (isHoriz.current && dx < 0) {
      e.stopPropagation();
      setSwipeX(Math.max(dx, -OPEN_SNAP));
    } else if (isHoriz.current && dx > 0 && swipeX < 0) {
      setSwipeX(Math.min(0, swipeX + dx));
    }
  }
  function onTouchEnd() {
    setSwiping(false);
    setSwipeX(prev => prev < -OPEN_THRESHOLD ? -OPEN_SNAP : 0);
  }
  // Souris (PC) : glisser avec le bouton enfoncé
  const dragged = useRef(false);
  function onMouseDown(e) {
    if (e.button !== 0) return;
    startX.current = e.clientX;
    dragged.current = false;
    const base = swipeX;
    setSwiping(true);
    function move(ev) {
      const dx = ev.clientX - startX.current;
      if (Math.abs(dx) > 5) dragged.current = true;
      if (!dragged.current) return;
      ev.preventDefault();
      setSwipeX(Math.min(0, Math.max(base + dx, -OPEN_SNAP)));
    }
    function up() {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      setSwiping(false);
      setSwipeX(prev => prev < -OPEN_THRESHOLD ? -OPEN_SNAP : 0);
    }
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  }
  // Évite que le clic déclenché au relâchement d'un glissement ouvre/ferme la ligne
  function onClickCapture(e) {
    if (dragged.current) { e.stopPropagation(); e.preventDefault(); dragged.current = false; }
  }
  function close() { setSwipeX(0); }
  const isOpen = swipeX <= -OPEN_SNAP + 4;

  return { swipeX, swiping, isOpen, onTouchStart, onTouchMove, onTouchEnd, onMouseDown, onClickCapture, close };
}

// ─── TX ROW ───────────────────────────────────────────────────────────────────
function TxRow({ tx, onDelete, subcats, envelopes, incomeRules, last }) {
  const [open, setOpen] = useState(false);
  const { swipeX, swiping, isOpen, onTouchStart, onTouchMove, onTouchEnd, onMouseDown, onClickCapture, close: swClose } = useSwipeDelete(onDelete);
  const isInc = tx.type === "income";
  const sc = subcats.find(s => s.id === tx.subcatId);
  const env = envelopes.find(e => e.id === sc?.envelopeId);
  const rule = incomeRules[tx.incomeType] || tx.incomeSnap;

  return (
    <div style={{position:"relative",overflow:"hidden"}}>
      {/* Delete button revealed on swipe */}
      <div style={{position:"absolute",right:0,top:0,bottom:0,width:isOpen?72:0,background:"#DC2626",display:"flex",alignItems:"center",justifyContent:"center",cursor:"pointer",overflow:"hidden",transition:swiping?"none":"width .2s ease"}}
        onClick={()=>{ swClose(); onDelete(tx.id); }}>
        <IconTrash size={20} color="#fff"/>
      </div>
      {/* Row content */}
      <div
        onTouchStart={onTouchStart} onTouchMove={onTouchMove} onTouchEnd={onTouchEnd} onMouseDown={onMouseDown} onClickCapture={onClickCapture}
        style={{transform:`translateX(${swipeX}px)`,transition:swiping?"none":"transform .2s ease",background:T.card,position:"relative",zIndex:1}}>
        <div onClick={()=>{ if(swipeX<0){swClose();return;} setOpen(!open); }}
          style={{display:"flex",alignItems:"center",gap:12,padding:"13px 16px",cursor:"pointer",borderBottom:(!last||open)?`1px solid ${T.border}`:"none"}}>
          <div style={{width:42,height:42,borderRadius:13,background:isInc?T.isDark?"#061510":T.card2:(env?.bg||T.muted),display:"flex",alignItems:"center",justifyContent:"center",fontSize:18,flexShrink:0}}>
            {isInc?<Glyph v={rule?.icon} size={20} color={T.text}/>:<Ic n="cash" size={20} color={env?env.color:T.text}/>}
          </div>
          <div style={{flex:1,minWidth:0}}>
            <div style={{fontSize:14,fontWeight:600,color:T.text,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>
              {noEmoji(tx.label)||(isInc?rule?.label:sc?.label||"Dépense")}
            </div>
            <div style={{fontSize:12,color:T.sub,display:"flex",gap:6,alignItems:"center"}}>
              {!isInc&&env&&<span style={{color:envTextColor(env.color),fontSize:8}}>●</span>}
              {!isInc&&<span>{sc?.label}</span>}
              <span>{fmtD(tx.date)}</span>
              {tx.recur&&tx.recur!=="none"&&<span style={{color:T.accentText,display:"inline-flex"}}><Ic n="repeat" size={13}/></span>}
            </div>
          </div>
          <div style={{fontSize:15,fontWeight:800,color:isInc?T.accentText:T.danger,flexShrink:0,fontFamily:"monospace"}}>{isInc?"+":"−"}{fmt(tx.amount)}</div>
        </div>
        {open&&(
          <div style={{background:T.card2,padding:"10px 16px",borderBottom:`1px solid ${T.border}`}}>
            {tx.note&&<div style={{fontSize:12,color:T.sub,marginBottom:6}}><IcText n="note" size={13}>{tx.note}</IcText></div>}
            {tx.fallbackCovered>0&&<div style={{fontSize:12,color:T.sub,marginBottom:6}}>→ {fmt(tx.fallbackCovered)} payés par {envelopes.find(e=>e.id===tx.fallbackEnvId)?.label||"une autre enveloppe"}</div>}
            {tx.borrowed>0&&<div style={{fontSize:12,color:T.danger,marginBottom:6}}><IcText n="card" size={13}>{fmt(tx.borrowed)} empruntés{tx.lender?` à ${tx.lender}`:""}</IcText></div>}
            {isInc&&rule&&<div style={{fontSize:12,marginBottom:6}}>{Object.entries(rule.split).filter(([,p])=>p>0).map(([k,p])=>{ const e=envelopes.find(x=>x.id===k); return <span key={k} style={{marginRight:8,color:e?.color}}>{e?.label} {fmt(tx.amount*p/100)}</span>; })}</div>}
            {tx.recur&&tx.recur!=="none"&&<div style={{fontSize:12,color:T.accentText,marginBottom:6}}><IcText n="repeat" size={13}>{RECUR_OPTIONS.find(r=>r.id===tx.recur)?.label}</IcText></div>}
          </div>
        )}
      </div>
    </div>
  );
}

function RecurRow({ re, subcats, envelopes, onPay, onToggle, onDelete }) {
  const sc=subcats.find(s=>s.id===re.subcatId);
  const env=envelopes.find(e=>e.id===sc?.envelopeId);
  const days=daysUntil(re.nextDate);
  const urgent=days<=3&&days>=0;
  const overdue=days<0;
  const sw=useSwipeDelete(()=>onDelete(re.id));
  const [paid, setPaid] = useState(false);
  function handlePay() {
    onPay(re);
    setPaid(true);
    setTimeout(()=>setPaid(false), 1500);
  }
  return (
    <div style={{position:"relative",overflow:"hidden",borderRadius:14,marginBottom:10}}>
      <div style={{position:"absolute",right:0,top:0,bottom:0,width:sw.isOpen?72:0,background:"#DC2626",display:"flex",alignItems:"center",justifyContent:"center",cursor:"pointer",borderRadius:"0 14px 14px 0",overflow:"hidden",transition:sw.swiping?"none":"width .2s ease"}}
        onClick={()=>{ sw.close(); onDelete(re.id); }}>
        <IconTrash size={20} color="#fff"/>
      </div>
      <div onTouchStart={sw.onTouchStart} onTouchMove={sw.onTouchMove} onTouchEnd={sw.onTouchEnd} onMouseDown={sw.onMouseDown} onClickCapture={sw.onClickCapture}
        onClick={()=>{ if(sw.isOpen) sw.close(); }}
        style={{transform:`translateX(${sw.swipeX}px)`,transition:sw.swiping?"none":"transform .2s ease",background:T.card,borderRadius:14,padding:"14px 16px",border:`1.5px solid ${overdue?"#F87171":urgent?"#FBBF24":T.border}`,opacity:re.active?1:0.5,position:"relative",zIndex:1}}>
        <div style={{display:"flex",alignItems:"flex-start",justifyContent:"space-between",marginBottom:8}}>
          <div style={{flex:1}}>
            <div style={{fontSize:15,fontWeight:700,color:T.text}}>{re.label}</div>
            <div style={{fontSize:11,color:T.sub,marginTop:2,display:"flex",gap:8,alignItems:"center"}}>
              {env&&<span style={{color:envTextColor(env.color)}}>● {env.label}</span>}
              <span>{sc?.label}</span>
              <span>· {RECUR_OPTIONS.find(r=>r.id===re.period)?.label}</span>
            </div>
          </div>
          <div style={{fontSize:17,fontWeight:800,color:T.danger,marginLeft:8}}>{fmt(re.amount)}</div>
        </div>
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:10}}>
          <div style={{fontSize:12,color:overdue?T.danger:urgent?T.warn:T.sub}}>
            {overdue?`En retard de ${Math.abs(days)}j`:days===0?"Aujourd'hui !":urgent?`Dans ${days}j`:`Prochain : ${new Date(re.nextDate).toLocaleDateString("fr-FR",{day:"numeric",month:"short"})}`}
          </div>
          {(overdue||urgent)&&<div style={{width:8,height:8,borderRadius:"50%",background:overdue?"#F87171":"#FBBF24"}}/>}
        </div>
        <div style={{display:"flex",gap:6}}>
          <button onClick={handlePay} disabled={!re.active||paid} style={{flex:1,padding:"8px 0",borderRadius:10,border:"none",background:paid?"#34D399":re.active?T.accent:T.muted,color:paid?"#020303":re.active?T.accentBtn:T.sub,fontSize:12,fontWeight:700,cursor:re.active?"pointer":"default",transition:"all .2s"}}>
            {paid?"Payé !":"Payer maintenant"}
          </button>
          <button onClick={()=>onToggle(re.id)} style={{padding:"8px 12px",borderRadius:10,border:`1px solid ${T.border}`,background:"none",color:re.active?T.warn:T.sub,fontSize:11,fontWeight:600,cursor:"pointer"}}>
            {re.active?"Pause":"Activer"}
          </button>
        </div>
      </div>
    </div>
  );
}
function daysUntil(dateStr) {
  const diff = new Date(dateStr) - new Date();
  return Math.ceil(diff/(1000*60*60*24));
}

// ─── FEEDBACK HOOK ────────────────────────────────────────────────────────────
function useFeedback(msg, duration=1500) {
  const [shown, setShown] = useState(false);
  function trigger() { setShown(true); setTimeout(()=>setShown(false), duration); }
  return [shown, trigger, shown ? msg : null];
}
function EnvRow({ env, isLast, editingColor, editingEnv, editingLabel, setEC, setEEv, setEL, inp, safeSetEnv, envelopes, subcats, setSub, setIR, setBal, setEnvMax }) {
  const sw = useSwipeDelete(()=>{});
  const canDelete = !env.system && envelopes.length>1;
  function doDelete() {
    const delId=env.id;
    safeSetEnv(envelopes.filter(x=>x.id!==delId));
    setSub(subcats.filter(s=>s.envelopeId!==delId));
    setIR(rules=>Object.fromEntries(Object.entries(rules).map(([k,r])=>{const{[delId]:_,...rest}=r.split;return[k,{...r,split:rest}];})));
    setBal(b=>{const{[delId]:_,...rest}=b;return rest;});
    setEnvMax(m=>{const{[delId]:_,...rest}=m;return rest;});
  }
  return (
    <div style={{position:"relative",overflow:"hidden"}}>
      {canDelete&&<div style={{position:"absolute",right:0,top:0,bottom:0,width:sw.isOpen?72:0,background:"#DC2626",display:"flex",alignItems:"center",justifyContent:"center",cursor:"pointer",overflow:"hidden",transition:sw.swiping?"none":"width .2s ease"}} onClick={()=>{sw.close();doDelete();}}><IconTrash size={20} color="#fff"/></div>}
      <div onTouchStart={canDelete?sw.onTouchStart:undefined} onTouchMove={canDelete?sw.onTouchMove:undefined} onTouchEnd={canDelete?sw.onTouchEnd:undefined} onMouseDown={canDelete?sw.onMouseDown:undefined} onClickCapture={canDelete?sw.onClickCapture:undefined}
        style={{transform:`translateX(${sw.swipeX}px)`,transition:sw.swiping?"none":"transform .2s ease",background:T.card,position:"relative",zIndex:1}}>
        <div style={{display:"flex",alignItems:"center",gap:12,padding:"13px 16px",borderBottom:(isLast&&editingColor!==env.id)?undefined:`1px solid ${T.border}`}}>
          <div onClick={()=>setEC(editingColor===env.id?null:env.id)} style={{width:22,height:22,borderRadius:"50%",background:env.color,flexShrink:0,cursor:"pointer",border:editingColor===env.id?`2px solid ${T.text}`:"2px solid transparent",transition:"border .15s"}}/>
          {editingEnv===env.id&&!env.system?(
            <input value={editingLabel} onChange={e=>setEL(e.target.value)} onBlur={()=>{safeSetEnv(envelopes.map(x=>x.id===env.id?{...x,label:editingLabel}:x));setEEv(null);}} autoFocus style={{...inp,flex:1,padding:"4px 8px",fontSize:14}}/>
          ):(
            <div style={{flex:1}} onClick={()=>{if(!env.system){setEEv(env.id);setEL(env.label);}}}>
              <div style={{fontSize:14,fontWeight:600,color:T.text,display:"flex",alignItems:"center",gap:6}}>{env.label}{env.system&&<span style={{fontSize:9,color:T.sub,background:T.muted,padding:"2px 6px",borderRadius:6,fontWeight:700,letterSpacing:0.5}}>SYSTÈME</span>}</div>
              <div style={{fontSize:10,color:T.sub,marginTop:1}}>{env.system?"Non modifiable — rôle réservé":"Tap sur le point pour changer la couleur"}</div>
            </div>
          )}
          {env.system&&<span style={{fontSize:11,color:T.sub,padding:"0 4px",fontWeight:600}}><Ic n="lock" size={12}/></span>}
        </div>
        {editingColor===env.id&&(
          <div style={{padding:"10px 16px 14px",background:T.bg,borderBottom:`1px solid ${T.border}`}}>
            <div style={{fontSize:10,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:8}}>CHOISIR UNE COULEUR</div>
            <div style={{display:"flex",gap:8,flexWrap:"wrap",marginBottom:10}}>
              {["#F87171","#FBBF24","#34D399","#B4FF00","#60A5FA","#A78BFA","#F472B6","#FB923C","#94A3B8","#E2E8F0","#818CF8","#2DD4BF"].map(c=>(
                <button key={c} onClick={()=>safeSetEnv(prev=>prev.map(x=>x.id===env.id?{...x,color:c,bg:c+"22"}:x))} style={{width:28,height:28,borderRadius:"50%",background:c,border:env.color===c?`3px solid ${T.text}`:"3px solid transparent",cursor:"pointer",flexShrink:0}}/>
              ))}
              <div style={{position:"relative",width:28,height:28}}>
                <input type="color" value={env.color} onChange={e=>{const val=e.target.value;safeSetEnv(prev=>prev.map(x=>x.id===env.id?{...x,color:val,bg:val+"22"}:x));}} style={{width:"100%",height:"100%",borderRadius:"50%",border:"none",cursor:"pointer",padding:0,background:"none"}}/>
              </div>
            </div>
            <button onClick={()=>setEC(null)} style={{fontSize:12,color:T.accentText,background:"none",border:"none",cursor:"pointer",fontWeight:700}}>✓ Fermer</button>
          </div>
        )}
      </div>
    </div>
  );
}

function SubcatRow({ sc, env, subcats, setSub, editingSubcat, setESC, editingSubLabel, setESL, isLast }) {
  const sw = useSwipeDelete(()=>{});
  function doDelete() { setSub(subcats.filter(x=>x.id!==sc.id)); }
  return (
    <div style={{position:"relative",overflow:"hidden"}}>
      <div style={{position:"absolute",right:0,top:0,bottom:0,width:sw.isOpen?72:0,background:"#DC2626",display:"flex",alignItems:"center",justifyContent:"center",cursor:"pointer",overflow:"hidden",transition:sw.swiping?"none":"width .2s ease"}} onClick={()=>{sw.close();doDelete();}}><IconTrash size={20} color="#fff"/></div>
      <div onTouchStart={sw.onTouchStart} onTouchMove={sw.onTouchMove} onTouchEnd={sw.onTouchEnd} onMouseDown={sw.onMouseDown} onClickCapture={sw.onClickCapture}
        style={{transform:`translateX(${sw.swipeX}px)`,transition:sw.swiping?"none":"transform .2s ease",background:T.card,position:"relative",zIndex:1}}>
        <div style={{display:"flex",alignItems:"center",gap:12,padding:"12px 16px",borderBottom:isLast?undefined:`1px solid ${T.border}`}}>
          <span style={{width:8,height:8,borderRadius:"50%",background:env.color,flexShrink:0}}/>
          {editingSubcat===sc.id?(
            <input value={editingSubLabel} onChange={e=>setESL(e.target.value)} onBlur={()=>{if(editingSubLabel.trim())setSub(subcats.map(x=>x.id===sc.id?{...x,label:editingSubLabel.trim()}:x));setESC(null);}} onKeyDown={e=>{if(e.key==="Enter")e.target.blur();}} autoFocus style={{flex:1,padding:"3px 6px",borderRadius:6,border:`1px solid ${env.color}60`,background:T.bg,color:T.text,fontSize:14,outline:"none"}}/>
          ):(
            <div onClick={()=>{setESC(sc.id);setESL(sc.label);}} style={{flex:1,fontSize:14,color:T.text,cursor:"pointer"}}>{sc.label}</div>
          )}
        </div>
      </div>
    </div>
  );
}

const IR_COLORS = ["#F87171","#FBBF24","#34D399","#B4FF00","#60A5FA","#A78BFA","#F472B6","#FB923C","#94A3B8","#2DD4BF"];
function IRRow({ k, r, incomeRules, setIR, onDeleteRule, editingIR, setEIR, editingIRLabel, setEIRL, envelopes }) {
  const archived = !!r.archived;
  const activeCount = Object.values(incomeRules).filter(x=>!x.archived).length;
  // On garde toujours au moins un type actif : le dernier ne peut être ni archivé ni supprimé
  const canArchive = archived || activeCount > 1;
  const canDelete = archived || activeCount > 1;
  const nBtn = (canArchive?1:0) + (canDelete?1:0);
  const sw = useSwipeDelete(()=>{}, nBtn*72);
  const [pick,setPick] = useState(false);
  const patch = (o) => setIR(rules=>({...rules,[k]:{...rules[k],...o}}));
  const btn = (bg, onClick, children) => (
    <div onClick={onClick} style={{width:72,background:bg,display:"flex",alignItems:"center",justifyContent:"center",cursor:"pointer",flexShrink:0}}>{children}</div>
  );
  return (
    <div style={{position:"relative",overflow:"hidden",marginBottom:16,borderRadius:8,opacity:archived?0.7:1}}>
      {nBtn>0&&<div style={{position:"absolute",right:0,top:0,bottom:0,width:sw.isOpen?nBtn*72:0,display:"flex",overflow:"hidden",transition:sw.swiping?"none":"width .2s ease"}}>
        {canArchive&&btn(archived?"#16A34A":"#64748B",()=>{sw.close();patch({archived:!archived});},<Ic n={archived?"undo":"archive"} size={20} color="#fff"/>)}
        {canDelete&&btn("#DC2626",()=>{sw.close();onDeleteRule(k);},<IconTrash size={20} color="#fff"/>)}
      </div>}
      <div onTouchStart={nBtn?sw.onTouchStart:undefined} onTouchMove={nBtn?sw.onTouchMove:undefined} onTouchEnd={nBtn?sw.onTouchEnd:undefined} onMouseDown={nBtn?sw.onMouseDown:undefined} onClickCapture={nBtn?sw.onClickCapture:undefined}
        style={{transform:`translateX(${sw.swipeX}px)`,transition:sw.swiping?"none":"transform .2s ease",position:"relative",zIndex:1,background:T.bg}}>
        <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:6}}>
          <button onClick={()=>setPick(v=>!v)} aria-label="Changer l'icône et la couleur" style={{background:pick?T.card2:"none",border:`1px solid ${pick?r.color:"transparent"}`,borderRadius:8,padding:4,cursor:"pointer",display:"flex",color:envTextColor(r.color)}}>
            <Glyph v={r.icon} size={18}/>
          </button>
          {editingIR===k?(
            <input value={editingIRLabel} onChange={e=>setEIRL(e.target.value)} onBlur={()=>{if(editingIRLabel.trim())patch({label:editingIRLabel.trim()});setEIR(null);}} onKeyDown={e=>{if(e.key==="Enter")e.target.blur();}} autoFocus style={{flex:1,padding:"3px 6px",borderRadius:6,border:`1px solid ${r.color}60`,background:T.bg,color:T.text,fontSize:14,fontWeight:700,outline:"none"}}/>
          ):(
            <span onClick={()=>{setEIR(k);setEIRL(r.label);}} style={{fontSize:14,fontWeight:700,color:T.text,cursor:"pointer",flex:1}}>{r.label}{archived&&<span style={{marginLeft:8,fontSize:10,fontWeight:700,color:T.sub,letterSpacing:1}}>TERMINÉ</span>}</span>
          )}
        </div>
        {pick&&(
          <div style={{background:T.card,border:`1px solid ${T.border}`,borderRadius:12,padding:"10px 12px",marginBottom:8}}>
            <IconPicker value={r.icon} onChange={ic=>patch({icon:ic})}/>
            <div style={{display:"flex",gap:8,flexWrap:"wrap",marginTop:10}}>
              {IR_COLORS.map(c=>(
                <button key={c} onClick={()=>patch({color:c})} aria-label={c}
                  style={{width:26,height:26,borderRadius:"50%",background:c,border:r.color===c?`3px solid ${T.text}`:`2px solid ${T.border}`,cursor:"pointer",padding:0}}/>
              ))}
            </div>
          </div>
        )}
        <SplitEditor key={k} ruleKey={k} rule={r} envelopes={envelopes} setIncomeRules={setIR}/>
      </div>
    </div>
  );
}

// ─── SPLIT EDITOR ─────────────────────────────────────────────────────────────
function SplitEditor({ ruleKey, rule, envelopes, setIncomeRules }) {
  const envIds = envelopes.map(e=>e.id);
  const cleanSplit = Object.fromEntries(envIds.map(id => [id, rule.split[id] ?? 0]));
  const [splits,setSplits]=useState(cleanSplit);
  const [applied, setApplied] = useState(false);

  useEffect(() => {
    setSplits(prev => Object.fromEntries(envIds.map(id => [id, prev[id] ?? rule.split[id] ?? 0])));
  }, [envIds.join(",")]);

  const total=Object.values(splits).reduce((a,v)=>a+(parseFloat(v)||0),0);
  const valid=Math.round(total)===100;
  function apply(){
    if(!valid) return;
    const purged = Object.fromEntries(envIds.map(id=>[id, parseFloat(splits[id])||0]));
    setIncomeRules(r=>({...r,[ruleKey]:{...r[ruleKey],split:purged}}));
    setApplied(true); setTimeout(()=>setApplied(false),1500);
  }
  return (
    <div style={{background:T.card,borderRadius:12,padding:"12px 14px",border:`1px solid ${T.border}`,marginBottom:8}}>
      <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:10}}>
        <Glyph v={rule.icon} size={16}/>
        <span style={{fontSize:13,fontWeight:700,color:envTextColor(rule.color)}}>{rule.label}</span>
        <span style={{marginLeft:"auto",fontSize:12,fontWeight:700,color:valid?(T.isDark?"#34D399":T.greenText):T.danger}}>{Math.round(total)}% / 100%</span>
      </div>
      {envelopes.map(env=>(
        <div key={env.id} style={{display:"flex",alignItems:"center",gap:10,marginBottom:8}}>
          <span style={{width:8,height:8,borderRadius:"50%",background:env.color,flexShrink:0}}/>
          <span style={{fontSize:12,color:T.text,flex:1}}>{env.label}</span>
          <input type="number" min="0" max="100" value={splits[env.id]??0} onChange={e=>setSplits(s=>({...s,[env.id]:e.target.value}))}
            style={{width:52,padding:"4px 8px",borderRadius:8,border:`1px solid ${T.border}`,background:T.bg,color:T.text,fontSize:13,fontWeight:700,outline:"none",textAlign:"center"}}/>
          <span style={{fontSize:12,color:T.sub}}>%</span>
        </div>
      ))}
      <button onClick={apply} disabled={!valid||applied} style={{width:"100%",padding:"8px 0",borderRadius:10,border:"none",background:applied?"#34D399":valid?T.accent:T.muted,color:applied?"#020303":valid?T.accentBtn:T.sub,fontSize:13,fontWeight:700,cursor:valid?"pointer":"not-allowed",marginTop:4,transition:"all .2s"}}>
        {applied?"Répartition sauvée !":valid?"✓ Appliquer":"Total doit être 100%"}
      </button>
    </div>
  );
}

// ─── SINKING FUND CARD ────────────────────────────────────────────────────────
function SinkingCard({ fund, onDelete, onAdd, onUse, tresorerie, totalAlloue }) {
  const [addAmt,setAddAmt]     = useState("");
  const [useModal,setUseModal] = useState(false);
  const [useAmt,setUseAmt]     = useState(String(fund.current));
  const [useLabel,setUseLabel] = useState(fund.label);
  const [afterAction,setAfterAction] = useState("close");
  const [addFeedback, setAddFeedback] = useState(false);
  const sw = useSwipeDelete(()=>onDelete(fund.id));

  const pct       = Math.min(100,Math.round((fund.current/fund.goal)*100));
  const remaining = fund.goal - fund.current;
  const monthsLeft= fund.monthly>0 ? Math.ceil(remaining/fund.monthly) : null;
  const sfDisponible = Math.max(0, tresorerie - totalAlloue);
  const inputAmt  = parseFloat(addAmt)||0;
  const canAdd    = inputAmt>0 && inputAmt<=sfDisponible && inputAmt<=(fund.goal-fund.current);
  const errMsg    = inputAmt>sfDisponible ? `Max disponible : ${fmt(sfDisponible)}`
                  : inputAmt>(fund.goal-fund.current) ? `Dépasse l'objectif` : null;
  const isGoalReached = pct >= 100;

  return (
    <div style={{position:"relative",overflow:"hidden",borderRadius:14,marginBottom:10}}>
      {/* Delete bg */}
      <div style={{position:"absolute",right:0,top:0,bottom:0,width:sw.isOpen?72:0,background:"#DC2626",display:"flex",alignItems:"center",justifyContent:"center",cursor:"pointer",borderRadius:sw.isOpen?"0 14px 14px 0":0,overflow:"hidden",transition:sw.swiping?"none":"width .2s ease"}}
        onClick={()=>{ sw.close(); onDelete(fund.id); }}>
        <IconTrash size={20} color="#fff"/>
      </div>
      {/* Card content */}
      <div onTouchStart={sw.onTouchStart} onTouchMove={sw.onTouchMove} onTouchEnd={sw.onTouchEnd} onMouseDown={sw.onMouseDown} onClickCapture={sw.onClickCapture}
        style={{transform:`translateX(${sw.swipeX}px)`,transition:sw.swiping?"none":"transform .2s ease",position:"relative",zIndex:1}}>
    <div style={{background:T.card2,borderRadius:14,padding:"14px 16px",border:`1px solid ${isGoalReached?T.accent+"60":T.border}`}}>

      {/* Header */}
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:8}}>
        <div>
          <div style={{fontSize:14,fontWeight:700,color:T.text}}><span style={{display:"inline-flex",alignItems:"center",gap:6}}><Glyph v={fund.icon} size={16}/>{fund.label}</span></div>
          {monthsLeft&&pct<100&&<div style={{fontSize:11,color:T.sub,marginTop:2}}>~{monthsLeft} mois restants</div>}
          {isGoalReached&&<div style={{fontSize:11,color:T.greenText,marginTop:2,fontWeight:600}}>Objectif atteint</div>}
        </div>
      </div>

      {/* Montants + barre */}
      <div style={{display:"flex",justifyContent:"space-between",marginBottom:6}}>
        <span style={{fontSize:13,fontWeight:800,color:T.accentText}}>{fmt(fund.current)}</span>
        <span style={{fontSize:12,color:T.sub}}>/ {fmt(fund.goal)}</span>
      </div>
      <div style={{height:6,background:T.muted,borderRadius:4,marginBottom:4,overflow:"hidden"}}>
        <div style={{height:"100%",width:pct+"%",background:pct>=100?"#5FD34A":"#B4FF00",borderRadius:4,transition:"width .4s"}}/>
      </div>
      <div style={{fontSize:11,color:T.sub,marginBottom:10}}>{pct}% atteint{""}</div>

      {/* Versement (seulement si pas encore atteint) */}
      {pct<100&&(
        <>
          <div style={{display:"flex",gap:6,marginBottom:errMsg?4:0}}>
            <input value={addAmt} onChange={e=>setAddAmt(e.target.value)} type="number"
              placeholder={sfDisponible>0?`Max ${fmt(sfDisponible)}`:"Trésorerie épuisée"}
              disabled={sfDisponible<=0}
              style={{flex:1,padding:"7px 10px",borderRadius:9,border:`1px solid ${errMsg?"#F87171":canAdd?T.accent:T.border}`,background:T.bg,color:sfDisponible>0?T.text:T.sub,fontSize:13,outline:"none"}}/>
            <button onClick={()=>{ if(!canAdd)return; onAdd(fund.id,inputAmt); setAddAmt(""); setAddFeedback(true); setTimeout(()=>setAddFeedback(false),1500); }}
              disabled={!canAdd}
              style={{padding:"7px 14px",borderRadius:9,border:"none",background:addFeedback?"#34D399":canAdd?T.accent:T.muted,color:addFeedback?"#020303":canAdd?T.accentBtn:T.sub,fontSize:12,fontWeight:700,cursor:canAdd?"pointer":"not-allowed",transition:"all .2s",minWidth:40}}>
              {addFeedback?"✓":"+"}
            </button>
          </div>
          {errMsg&&<div style={{fontSize:11,color:T.danger,marginBottom:6}}>{errMsg}</div>}
        </>
      )}

      {/* Bouton Utiliser */}
      <button onClick={()=>{ setUseAmt(String(fund.current)); setUseLabel(fund.label); setUseModal(true); }}
        style={{width:"100%",marginTop:pct<100?8:0,padding:"9px 0",borderRadius:10,border:`1px solid ${isGoalReached?T.green:T.border}`,background:isGoalReached?T.card2:"none",color:isGoalReached?T.greenText:T.sub,fontSize:13,fontWeight:700,cursor:"pointer",transition:"all .2s"}}>
        {isGoalReached ? "Utiliser ce fond" : "Utiliser partiellement"}
      </button>

      {/* Modal Utiliser */}
      {useModal&&(
        <div style={{position:"fixed",inset:0,background:"rgba(2,3,3,0.96)",zIndex:900,display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"flex-end",padding:"0 0 32px"}}>
          <div style={{width:"100%",maxWidth:430,background:T.card,borderRadius:"20px 20px 0 0",border:`1px solid ${T.border}`,padding:"24px 20px 8px"}}>

            <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:20}}>
              <Glyph v={fund.icon} size={22}/>
              <div>
                <div style={{fontSize:16,fontWeight:800,color:T.text}}>Utiliser — {fund.label}</div>
                <div style={{fontSize:12,color:T.sub}}>Disponible dans ce fond : {fmt(fund.current)}</div>
              </div>
            </div>

            {/* Label dépense */}
            <div style={{fontSize:10,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:6}}>LIBELLÉ DE LA DÉPENSE</div>
            <input value={useLabel} onChange={e=>setUseLabel(e.target.value)}
              style={{width:"100%",padding:"10px 12px",borderRadius:10,border:`1px solid ${T.border}`,background:T.bg,color:T.text,fontSize:14,outline:"none",marginBottom:14,boxSizing:"border-box"}}/>

            {/* Montant */}
            <div style={{fontSize:10,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:6}}>MONTANT À UTILISER</div>
            <input type="number" value={useAmt} onChange={e=>setUseAmt(e.target.value)}
              style={{width:"100%",padding:"10px 12px",borderRadius:10,border:`1px solid ${T.border}`,background:T.bg,color:T.accentText,fontSize:18,fontWeight:800,outline:"none",marginBottom:14,boxSizing:"border-box"}}/>

            {/* Après utilisation */}
            <div style={{fontSize:10,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:8}}>APRÈS UTILISATION</div>
            <div style={{display:"flex",gap:8,marginBottom:20}}>
              {[{id:"close",label:"Clôturer ce SF",desc:"Supprimer après utilisation"},{id:"reset",label:"Remettre à zéro",desc:"Recommencer l'épargne"}].map(opt=>(
                <button key={opt.id} onClick={()=>setAfterAction(opt.id)}
                  style={{flex:1,padding:"10px 8px",borderRadius:10,border:`1.5px solid ${afterAction===opt.id?T.accent:T.border}`,background:afterAction===opt.id?T.card2:T.bg,cursor:"pointer",textAlign:"center"}}>
                  <div style={{fontSize:12,fontWeight:700,color:afterAction===opt.id?T.accent:T.text,marginBottom:2}}>{opt.label}</div>
                  <div style={{fontSize:10,color:T.sub}}>{opt.desc}</div>
                </button>
              ))}
            </div>

            <div style={{display:"flex",gap:10,paddingBottom:8}}>
              <button onClick={()=>setUseModal(false)}
                style={{flex:1,padding:"13px 0",borderRadius:12,border:`1px solid ${T.border}`,background:"none",color:T.sub,fontSize:14,fontWeight:700,cursor:"pointer"}}>
                Annuler
              </button>
              <button onClick={()=>{
                const amt2 = parseFloat(useAmt)||0;
                if(!amt2||amt2>fund.current) return;
                onUse(fund.id, amt2, useLabel||fund.label, afterAction);
                setUseModal(false);
              }}
                style={{flex:2,padding:"13px 0",borderRadius:12,border:"none",background:"#B4FF00",color:"#020303",fontSize:14,fontWeight:800,cursor:"pointer"}}>
                Confirmer l'utilisation
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
      </div>
    </div>
  );
}

// ─── TRANSLATIONS ─────────────────────────────────────────────────────────────
const LANGS = { fr:"Français", en:"English" };
const I18N = {
  fr: {
    config:"Configuration",
    welcome:"Bienvenue",
    welcomeSub:"Configurons ton espace de gestion financière personnelle.",
    createNew:"Créer un nouveau profil",
    createNewSub:"Configure ton profil en quelques étapes.",
    importExisting:"Importer un profil existant",
    importExistingSub:"Tu as déjà un backup .json ? Restaure-le ici.",
    importBtn:"Choisir un fichier .json",
    importDoneLabel:"importé avec succès",
    lang:"Langue", langSub:"Langue de l'interface.",
    name:"Comment t'appelles-tu ?",
    nameSub:"Ce nom identifiera ton profil de gestion.",
    namePh:"Ex : Spec, Toky, Marie, Foyer…",
    nameEx:"Si tu gères les finances de ton foyer, tu peux mettre \"Foyer\" ou ton prénom.",
    currency:"Ta devise",
    currencySub:"Toutes tes transactions seront affichées dans cette devise.",
    currencyEx:"Si tu es à Madagascar, choisis Ariary. À Dakar ou Abidjan, choisis XOF.",
    envelopes:"Tes enveloppes",
    envelopesSub:"La Trésorerie est toujours incluse — c'est ta réserve intouchable.",
    envelopesEx:"Une enveloppe = une grande catégorie de ta vie. Ex : Survie (nourriture, loyer), Opérationnel (travail), Différable (loisirs), Donation (dîme, aider les autres).",
    envelopesAdd:"Nouvelle enveloppe…",
    subcats:"Tes sous-catégories",
    subcatsSub:"Détaille chaque enveloppe selon tes dépenses réelles.",
    subcatsEx:"Ex : dans Survie → Repas, Transport, Eau, Électricité. Dans Opérationnel → Data, Déplacements clients.",
    subcatsAdd:"Ajouter…",
    revenues:"Tes types de revenus",
    revenuesSub:"Comment répartir chaque revenu entre tes enveloppes ? Total = 100%.",
    revenuesEx:"Ex : ton loyer reçu va 60% en Survie, 30% en Trésorerie, 10% en Opérationnel. Une prestation va 50% en Trésorerie.",
    revenuesAdd:"+ Ajouter un type de revenu",
    back:"← Retour", next:"Continuer →", go:"C'est parti",
    system_label:"SYSTÈME", tresorerie:"Trésorerie",
    cancel:"Annuler", save:"Enregistrer",
    profileSettings:"Paramètres du profil",
    settingsLang:"Langue", settingsCurrency:"Devise",
  },
  en: {
    config:"Setup",
    welcome:"Welcome",
    welcomeSub:"Let's set up your personal finance space.",
    createNew:"Create a new profile",
    createNewSub:"Configure your profile in a few steps.",
    importExisting:"Import an existing profile",
    importExistingSub:"Already have a .json backup? Restore it here.",
    importBtn:"Choose a .json file",
    importDoneLabel:"imported successfully",
    lang:"Language", langSub:"Interface language.",
    name:"What's your name?",
    nameSub:"This name will identify your profile.",
    namePh:"E.g.: Alex, Marie, Household…",
    nameEx:"If you manage your household finances, you can use \"Household\" or your first name.",
    currency:"Your currency",
    currencySub:"All your transactions will be displayed in this currency.",
    currencyEx:"Choose the currency you use daily for your income and expenses.",
    envelopes:"Your envelopes",
    envelopesSub:"The Treasury is always included — it's your untouchable reserve.",
    envelopesEx:"An envelope = a major life category. E.g.: Survival (food, rent), Operations (work), Deferrable (leisure).",
    envelopesAdd:"New envelope…",
    subcats:"Your subcategories",
    subcatsSub:"Break down each envelope by your real expenses.",
    subcatsEx:"E.g.: under Survival → Meals, Transport, Water, Electricity. Under Operations → Data, Client travel.",
    subcatsAdd:"Add…",
    revenues:"Your income types",
    revenuesSub:"How to split each income across your envelopes? Total = 100%.",
    revenuesEx:"E.g.: regular rent income goes 60% to Survival, 30% to Treasury, 10% to Operations.",
    revenuesAdd:"+ Add income type",
    back:"← Back", next:"Continue →", go:"Let's go",
    system_label:"SYSTEM", tresorerie:"Treasury",
    cancel:"Cancel", save:"Save",
    profileSettings:"Profile settings",
    settingsLang:"Language", settingsCurrency:"Currency",
  },
};

// ─── ONBOARDING ───────────────────────────────────────────────────────────────
const OB_STEPS_CREATE = ["welcome","profil","devise","enveloppes","subcats","revenus"];
const OB_STEPS_IMPORT = ["welcome","import_confirm"];

function OnboardingScreen({ onComplete, prefillName="", onCloud=null }) {
  // Onboarding is always dark — override global T for this component's render
  T = DARK_THEME;

  const [mode, setMode]   = useState(null); // null | "create" | "import"
  const [step, setStep]   = useState(0);
  const [lang, setLang]   = useState("fr");
  const [pName, setPName] = useState(prefillName);
  const [currency, setCur]= useState("Ar");
  const [importedData, setImportedData] = useState(null);
  const [importErr, setImportErr]       = useState("");

  const t = I18N[lang];
  const steps   = mode==="import" ? OB_STEPS_IMPORT : OB_STEPS_CREATE;
  const step_id = steps[step] || "welcome";

  const [envs, setEnvs] = useState([
    { id:"survie",       label:"Survie",       color:T.danger },
    { id:"operationnel", label:"Opérationnel", color:"#34D399" },
    { id:"differable",   label:"Différable",   color:"#94A3B8" },
    { id:"donation",     label:"Donation",     color:"#F59E0B" },
  ]);
  const [newEnvLabel, setNEL] = useState("");
  const [newEnvColor, setNEC] = useState("#B4FF00");

  const [subcatMap, setSubcatMap] = useState({
    survie:       ["Repas","Transport","Eau","Électricité","Hygiène","Téléphone"],
    operationnel: ["Data","Déplacement client","Matériel"],
    differable:   ["Loisirs","Vêtements","Cadeaux"],
    donation:     ["Dîme","Don ponctuel","Aide famille"],
  });
  const [newScLabels, setNewScLabels] = useState({});

  const allEnvIds = () => ["tresorerie",...envs.map(e=>e.id)];
  const makeDefaultSplit = () => Object.fromEntries(allEnvIds().map(id=>[id,0]));
  const [rules, setRules] = useState([
    { key:"revenu1", label:"Revenu régulier", icon:"home", color:"#B4FF00",
      split:{ tresorerie:20, survie:60, operationnel:10, differable:0, donation:10 } },
    { key:"revenu2", label:"Revenu variable",  icon:"briefcase", color:"#A78BFA",
      split:{ tresorerie:45, survie:0,  operationnel:30, differable:15, donation:10 } },
  ]);

  const allRulesValid = rules.every(r=>{
    const tot = allEnvIds().reduce((a,id)=>a+(parseFloat(r.split[id])||0),0);
    return Math.round(tot)===100;
  });

  const canNext = step_id==="profil"       ? pName.trim().length>0
    : step_id==="devise"       ? true
    : step_id==="enveloppes"   ? envs.length>0
    : step_id==="subcats"      ? true
    : step_id==="revenus"      ? allRulesValid
    : step_id==="import_confirm" ? !!importedData&&pName.trim().length>0
    : false;

  function handleImportFile(file) {
    if(!file) return;
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const parsed = JSON.parse(e.target.result);
        if(!parsed.data){ setImportErr("Fichier invalide."); return; }
        setImportedData(parsed);
        if(parsed.profile?.name) setPName(parsed.profile.name);
        setImportErr("");
      } catch { setImportErr("Erreur de lecture du fichier."); }
    };
    reader.readAsText(file);
  }

  function finish() {
    if(importedData) {
      const TRES = { id:"tresorerie", label:t.tresorerie, color:"#B4FF00", bg:"#141005", system:true };
      let envList = importedData.data.env || DEFAULT_ENVELOPES;
      if(!envList.some(x=>x.id==="tresorerie")) envList=[TRES,...envList];
      envList = envList.map(x=>x.id==="tresorerie"?{...x,system:true}:x);
      onComplete({ name:pName.trim()||importedData.profile?.name||"Profil",
        currency:importedData.data.currency||"Ar", lang,
        envelopes:envList, incomeRules:importedData.data.ir||DEFAULT_INCOME_RULES,
        subcats:importedData.data.sub||DEFAULT_SUBCATS, imported:importedData.data });
      return;
    }
    const TRES = { id:"tresorerie", label:t.tresorerie, color:"#B4FF00", bg:"#141005", system:true };
    const fullEnvs = [TRES,...envs.map(e=>({...e,bg:T.card2}))];
    const irObj = {};
    rules.forEach(r=>{ irObj[r.key]={ label:r.label, icon:r.icon, color:r.color, split:r.split }; });
    const subcats = [];
    envs.forEach(e=>{ (subcatMap[e.id]||[]).forEach(lbl=>subcats.push({ id:uid(), label:lbl, envelopeId:e.id })); });
    onComplete({ name:pName.trim(), currency, lang, envelopes:fullEnvs, incomeRules:irObj, subcats, imported:null });
  }

  const inp = { width:"100%",padding:"12px 14px",borderRadius:12,border:`1px solid ${T.border}`,background:T.card,color:T.text,fontSize:15,outline:"none",boxSizing:"border-box" };
  const Btn = ({active,onClick,children,secondary}) => (
    <button onClick={onClick} disabled={active===false} style={{
      flex:1,padding:"14px 0",borderRadius:14,
      border:secondary?"1px solid #1E3D22":"none",
      background:secondary?"none":active===false?T.muted:T.accent,
      color:secondary?"#3A6040":active===false?"#3A6040":"#020303",
      fontSize:15,fontWeight:800,cursor:active===false?"not-allowed":"pointer",
    }}>{children}</button>
  );
  const ExBox = ({text}) => (
    <div style={{background:"#040C06",border:`1px solid ${T.border}`,borderRadius:10,padding:"10px 12px",marginBottom:18,fontSize:12,color:"#3A6040",lineHeight:1.6}}>{text}</div>
  );
  const dotSteps = OB_STEPS_CREATE.slice(1);
  const dotIndex = mode==="create" ? step-1 : -1;

  return (
    <div style={{position:"fixed",inset:0,background:"#020303",zIndex:500,overflowY:"auto",display:"flex",flexDirection:"column",alignItems:"center"}}>
      <div style={{width:"100%",maxWidth:430,flex:1,display:"flex",flexDirection:"column"}}>

        <div style={{padding:"52px 24px 20px",display:"flex",flexDirection:"column",alignItems:"center",gap:10}}>
          <div style={{width:52,height:52,borderRadius:14,overflow:"hidden"}}><img src="/icon-192.png" alt="Kajy" style={{width:"100%",height:"100%",objectFit:"cover"}}/></div>
          <div style={{fontSize:11,color:"#3A6040",letterSpacing:2,fontWeight:700,textTransform:"uppercase"}}>{t.config}</div>
          {mode==="create"&&step>0&&(
            <div style={{display:"flex",gap:5}}>
              {dotSteps.map((_,i)=>(
                <div key={i} style={{width:i===dotIndex?8:6,height:i===dotIndex?8:6,borderRadius:"50%",background:i<dotIndex?"#5FD34A":i===dotIndex?"#B4FF00":"#1E3D22",transition:"all .2s"}}/>
              ))}
            </div>
          )}
        </div>

        <div style={{flex:1,padding:"20px 24px 32px"}}>

          {step_id==="welcome"&&(
            <>
              <div style={{fontSize:24,fontWeight:800,color:"#E8FFD4",marginBottom:6}}>{t.welcome}</div>
              <div style={{fontSize:13,color:"#3A6040",marginBottom:28}}>{t.welcomeSub}</div>

              <button onClick={()=>{ setMode("create"); setStep(1); }}
                style={{width:"100%",padding:"18px 20px",borderRadius:14,border:"1.5px solid #B4FF00",background:T.card2,cursor:"pointer",textAlign:"left",marginBottom:12,display:"flex",flexDirection:"column",gap:4}}>
                <div style={{fontSize:15,fontWeight:800,color:T.accentText}}>✦ {t.createNew}</div>
                <div style={{fontSize:12,color:"#3A6040"}}>{t.createNewSub}</div>
              </button>

              <div style={{background:T.card,borderRadius:14,padding:"16px 20px",border:`1px solid ${T.border}`}}>
                <div style={{fontSize:14,fontWeight:700,color:"#E8FFD4",marginBottom:3}}>{t.importExisting}</div>
                <div style={{fontSize:12,color:"#3A6040",marginBottom:12}}>{t.importExistingSub}</div>
                {importedData?(
                  <div style={{display:"flex",alignItems:"center",gap:10}}>
                    <div style={{flex:1,padding:"10px 14px",borderRadius:10,background:T.card2,border:`1px solid ${T.accent}40`,color:T.accentText,fontSize:13,fontWeight:700}}>
                      ✓ {importedData.profile?.name||"Backup"} — {t.importDoneLabel}
                    </div>
                    <button onClick={()=>{ setMode("import"); setStep(1); }} style={{padding:"10px 16px",borderRadius:10,border:"none",background:"#B4FF00",color:"#020303",fontWeight:800,fontSize:13,cursor:"pointer"}}>
                      {t.next}
                    </button>
                  </div>
                ):(
                  <label style={{display:"block",padding:"11px 0",borderRadius:12,border:"1.5px dashed #1E3D22",background:T.bg,color:"#3A6040",fontSize:13,fontWeight:700,cursor:"pointer",textAlign:"center"}}>
                    {t.importBtn}
                    <input type="file" accept="application/json" style={{display:"none"}} onChange={e=>handleImportFile(e.target.files[0])}/>
                  </label>
                )}
                {importErr&&<div style={{fontSize:11,color:T.danger,marginTop:6}}>{importErr}</div>}
              </div>

              {onCloud&&(
                <button onClick={onCloud}
                  style={{width:"100%",marginTop:12,padding:"16px 20px",borderRadius:14,border:`1px solid ${T.border}`,background:T.card,cursor:"pointer",textAlign:"left"}}>
                  <div style={{fontSize:14,fontWeight:700,color:"#E8FFD4",marginBottom:3}}><IcText n="cloud" size={16}>Me connecter à mon compte</IcText></div>
                  <div style={{fontSize:12,color:"#3A6040"}}>Retrouve tes profils sauvegardés en ligne sur cet appareil.</div>
                </button>
              )}
            </>
          )}

          {step_id==="import_confirm"&&(
            <>
              <div style={{fontSize:22,fontWeight:800,color:"#E8FFD4",marginBottom:6}}>{t.name}</div>
              <div style={{fontSize:13,color:"#3A6040",marginBottom:12}}>{t.nameSub}</div>
              <ExBox text={t.nameEx}/>
              <input style={inp} value={pName} onChange={e=>setPName(e.target.value)} placeholder={t.namePh} autoFocus
                onKeyDown={e=>e.key==="Enter"&&canNext&&finish()}/>
              {importedData&&<div style={{fontSize:12,color:"#5FD34A",marginTop:10,fontWeight:600}}>✓ Données depuis "{importedData.profile?.name||"backup"}" prêtes</div>}
            </>
          )}

          {step_id==="profil"&&(
            <>
              <div style={{fontSize:22,fontWeight:800,color:"#E8FFD4",marginBottom:6}}>{t.name}</div>
              <div style={{fontSize:13,color:"#3A6040",marginBottom:12}}>{t.nameSub}</div>
              <ExBox text={t.nameEx}/>
              <input style={inp} value={pName} onChange={e=>setPName(e.target.value)} placeholder={t.namePh} autoFocus
                onKeyDown={e=>e.key==="Enter"&&canNext&&setStep(s=>s+1)}/>
            </>
          )}

          {step_id==="devise"&&(
            <>
              <div style={{fontSize:22,fontWeight:800,color:"#E8FFD4",marginBottom:6}}>{t.currency}</div>
              <div style={{fontSize:13,color:"#3A6040",marginBottom:12}}>{t.currencySub}</div>
              <ExBox text={t.currencyEx}/>
              <div style={{display:"flex",flexDirection:"column",gap:8}}>
                {CURRENCIES.map(c=>(
                  <button key={c.code} onClick={()=>setCur(c.code)} style={{padding:"13px 16px",borderRadius:12,border:`1.5px solid ${currency===c.code?T.chipBg:T.border}`,background:currency===c.code?T.chipBg:T.card,color:currency===c.code?T.chipText:T.text,fontSize:13,fontWeight:currency===c.code?700:500,cursor:"pointer",textAlign:"left",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                    {c.label}{currency===c.code&&<span style={{color:T.accentText}}>✓</span>}
                  </button>
                ))}
              </div>
            </>
          )}

          {step_id==="enveloppes"&&(
            <>
              <div style={{fontSize:22,fontWeight:800,color:"#E8FFD4",marginBottom:6}}>{t.envelopes}</div>
              <div style={{fontSize:13,color:"#3A6040",marginBottom:12}}>{t.envelopesSub}</div>
              <ExBox text={t.envelopesEx}/>
              <div style={{padding:"11px 14px",borderRadius:12,border:"1px solid #B4FF0030",background:T.card2,marginBottom:8,display:"flex",alignItems:"center",gap:10}}>
                <div style={{width:10,height:10,borderRadius:"50%",background:"#B4FF00",flexShrink:0}}/>
                <span style={{fontSize:14,color:T.accentText,fontWeight:700,flex:1}}>{t.tresorerie}</span>
                <span style={{fontSize:10,color:"#3A6040",fontWeight:700}}>{t.system_label}</span>
              </div>
              {envs.map((e,i)=>(
                <div key={e.id} style={{display:"flex",alignItems:"center",gap:8,marginBottom:8}}>
                  <div style={{width:12,height:12,borderRadius:"50%",background:e.color,flexShrink:0}}/>
                  <input value={e.label} onChange={ev=>setEnvs(p=>p.map((x,j)=>j===i?{...x,label:ev.target.value}:x))}
                    style={{...inp,flex:1,padding:"10px 12px",fontSize:14}}/>
                  <button onClick={()=>setEnvs(p=>p.filter((_,j)=>j!==i))} style={{background:T.isDark?"#1A0808":"#FEE2E2",border:"none",color:T.danger,borderRadius:8,width:34,height:34,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",padding:0,flexShrink:0}}><IconTrash size={17} color={T.danger}/></button>
                </div>
              ))}
              <div style={{display:"flex",gap:8,marginTop:8,alignItems:"center"}}>
                <div style={{width:12,height:12,borderRadius:"50%",background:newEnvColor,flexShrink:0}}/>
                <input value={newEnvLabel} onChange={e=>setNEL(e.target.value)} placeholder={t.envelopesAdd}
                  style={{...inp,flex:1,padding:"10px 12px",fontSize:14}}
                  onKeyDown={e=>{if(e.key==="Enter"&&newEnvLabel.trim()){setEnvs(p=>[...p,{id:uid(),label:newEnvLabel.trim(),color:newEnvColor}]);setNEL("");}}}/>
                <input type="color" value={newEnvColor} onChange={e=>setNEC(e.target.value)}
                  style={{width:34,height:34,borderRadius:8,border:"none",background:"none",cursor:"pointer",padding:0,flexShrink:0}}/>
                <button onClick={()=>{if(!newEnvLabel.trim())return;setEnvs(p=>[...p,{id:uid(),label:newEnvLabel.trim(),color:newEnvColor}]);setNEL("");}}
                  style={{padding:"0 14px",borderRadius:10,border:"none",background:"#B4FF00",color:"#020303",fontWeight:800,fontSize:18,cursor:"pointer",height:34,flexShrink:0}}>+</button>
              </div>
            </>
          )}

          {step_id==="subcats"&&(
            <>
              <div style={{fontSize:22,fontWeight:800,color:"#E8FFD4",marginBottom:6}}>{t.subcats}</div>
              <div style={{fontSize:13,color:"#3A6040",marginBottom:12}}>{t.subcatsSub}</div>
              <ExBox text={t.subcatsEx}/>
              {envs.map(e=>{
                const items=subcatMap[e.id]||[];
                const newLabel=newScLabels[e.id]||"";
                return (
                  <div key={e.id} style={{marginBottom:16}}>
                    <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:8}}>
                      <div style={{width:8,height:8,borderRadius:"50%",background:e.color}}/>
                      <span style={{fontSize:13,fontWeight:700,color:envTextColor(e.color)}}>{e.label}</span>
                    </div>
                    <div style={{display:"flex",flexWrap:"wrap",gap:6,marginBottom:8}}>
                      {items.map((lbl,li)=>(
                        <div key={li} style={{display:"flex",alignItems:"center",gap:4,padding:"5px 10px",borderRadius:20,background:T.card,border:`1px solid ${T.border}`}}>
                          <span style={{fontSize:12,color:"#E8FFD4"}}>{lbl}</span>
                          <button onClick={()=>setSubcatMap(m=>({...m,[e.id]:items.filter((_,j)=>j!==li)}))}
                            style={{background:"none",border:"none",color:T.danger,cursor:"pointer",padding:0,fontSize:13,lineHeight:1}}>×</button>
                        </div>
                      ))}
                    </div>
                    <div style={{display:"flex",gap:8}}>
                      <input value={newLabel} onChange={ev=>setNewScLabels(m=>({...m,[e.id]:ev.target.value}))}
                        placeholder={t.subcatsAdd} style={{...inp,flex:1,padding:"9px 12px",fontSize:13}}
                        onKeyDown={ev=>{if(ev.key==="Enter"&&newLabel.trim()){setSubcatMap(m=>({...m,[e.id]:[...items,newLabel.trim()]}));setNewScLabels(m=>({...m,[e.id]:""}));}}}/>
                      <button onClick={()=>{if(!newLabel.trim())return;setSubcatMap(m=>({...m,[e.id]:[...items,newLabel.trim()]}));setNewScLabels(m=>({...m,[e.id]:""}));}}
                        style={{padding:"0 14px",borderRadius:10,border:"none",background:"#B4FF00",color:"#020303",fontWeight:800,fontSize:18,cursor:"pointer",height:36,flexShrink:0}}>+</button>
                    </div>
                  </div>
                );
              })}
            </>
          )}

          {step_id==="revenus"&&(
            <>
              <div style={{fontSize:22,fontWeight:800,color:"#E8FFD4",marginBottom:6}}>{t.revenues}</div>
              <div style={{fontSize:13,color:"#3A6040",marginBottom:12}}>{t.revenuesSub}</div>
              <ExBox text={t.revenuesEx}/>
              {rules.map((r,ri)=>{
                const allE=[{id:"tresorerie",label:t.tresorerie,color:"#B4FF00"},...envs];
                const total=allE.reduce((a,e)=>a+(parseFloat(r.split[e.id])||0),0);
                const valid=Math.round(total)===100;
                return (
                  <div key={r.key} style={{background:T.card,borderRadius:14,padding:"14px",border:`1.5px solid ${valid?"#B4FF0040":"#122416"}`,marginBottom:12}}>
                    <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:12}}>
                      <Glyph v={r.icon} size={20}/>
                      <input value={r.label} onChange={e=>setRules(p=>p.map((x,i)=>i===ri?{...x,label:e.target.value}:x))}
                        style={{...inp,flex:1,padding:"6px 10px",fontSize:14,fontWeight:700}}/>
                      <span style={{fontSize:11,fontWeight:700,color:valid?(T.isDark?"#34D399":T.greenText):T.danger,flexShrink:0}}>{Math.round(total)}%</span>
                      {rules.length>1&&<button onClick={()=>setRules(p=>p.filter((_,i)=>i!==ri))} aria-label="Supprimer" style={{background:"none",border:"none",cursor:"pointer",padding:4,display:"flex",flexShrink:0}}><IconTrash size={17} color={T.danger}/></button>}
                    </div>
                    {allE.map(e=>(
                      <div key={e.id} style={{display:"flex",alignItems:"center",gap:10,marginBottom:8}}>
                        <div style={{width:8,height:8,borderRadius:"50%",background:e.color,flexShrink:0}}/>
                        <span style={{fontSize:13,color:"#E8FFD4",flex:1}}>{e.label}</span>
                        <input type="number" min="0" max="100" value={r.split[e.id]??0}
                          onChange={ev=>setRules(p=>p.map((x,i)=>i===ri?{...x,split:{...x.split,[e.id]:ev.target.value}}:x))}
                          style={{width:52,padding:"4px 8px",borderRadius:8,border:`1px solid ${T.border}`,background:T.bg,color:"#E8FFD4",fontSize:13,fontWeight:700,outline:"none",textAlign:"center"}}/>
                        <span style={{fontSize:12,color:"#3A6040"}}>%</span>
                      </div>
                    ))}
                  </div>
                );
              })}
              <button onClick={()=>setRules(p=>[...p,{key:uid(),label:"Nouveau revenu",icon:"cash",color:"#F472B6",split:makeDefaultSplit()}])}
                style={{width:"100%",padding:"11px 0",borderRadius:12,border:`1px solid ${T.border}`,background:T.card,color:"#3A6040",fontSize:13,fontWeight:700,cursor:"pointer",marginBottom:4}}>
                {t.revenuesAdd}
              </button>
            </>
          )}

        </div>

        <div style={{padding:"0 24px 40px",display:"flex",gap:10}}>
          {step>0&&step_id!=="import_confirm"&&(
            <Btn secondary onClick={()=>step===1?(setMode(null),setStep(0)):setStep(s=>s-1)}>{t.back}</Btn>
          )}
          {step_id==="import_confirm"&&(
            <>
              <Btn secondary onClick={()=>{ setMode(null); setStep(0); }}>{t.back}</Btn>
              <Btn active={canNext} onClick={finish}>{t.go}</Btn>
            </>
          )}
          {step_id!=="welcome"&&step_id!=="revenus"&&step_id!=="import_confirm"&&(
            <Btn active={canNext} onClick={()=>setStep(s=>s+1)}>{t.next}</Btn>
          )}
          {step_id==="revenus"&&(
            <Btn active={allRulesValid} onClick={finish}>{t.go}</Btn>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── PROFILE SETTINGS OVERLAY ────────────────────────────────────────────────
function ProfileSettingsOverlay({ ps_pid, profiles, pid, setLang, setCurrency, setSeuils, setCoussin, setBal, setEnvMax, onToggleTheme, onClose }) {
  const ps_cur    = pload(ps_pid, "currency", "Ar");
  const ps_lang   = pload(ps_pid, "lang", "fr");
  const ps_seuils = pload(ps_pid, SEUILS_KEY, { alerte:60000, blocage:25000 });

  const [custA, setCustA] = useState(String(ps_seuils.alerte||60000));
  const [custB, setCustB] = useState(String(ps_seuils.blocage||25000));
  const [coussinInput, setCoussinInput] = useState(String(pload(ps_pid,"coussin",100000)));
  const [coussinApplied, setCoussinApplied] = useState(false);
  const [seuilsApplied, setSeuilsApplied] = useState(false);
  const [audit, setAudit] = useState(null);
  const [auditDone, setAuditDone] = useState(false);

  // Compare les soldes affichés avec ceux que donne l'historique des transactions
  function runAudit() {
    const _env = pload(ps_pid,"env",DEFAULT_ENVELOPES), _sub = pload(ps_pid,"sub",DEFAULT_SUBCATS), _ir = pload(ps_pid,"ir",DEFAULT_INCOME_RULES);
    const _bal = pload(ps_pid,"bal",{});
    const r = recalcPure(pload(ps_pid,"txs",[]), _env, _sub, _ir);
    const rows = _env.map(e=>({ id:e.id, label:e.label, shown:Math.round(_bal[e.id]||0), calc:Math.round(r.bal[e.id]||0) }));
    setAuditDone(false);
    setAudit({ rows, bal:r.bal, diff:rows.some(x=>x.shown!==x.calc) });
  }
  function applyAudit() {
    const nb = { ...pload(ps_pid,"bal",{}) }, nm = { ...pload(ps_pid,"max",{}) };
    Object.keys(audit.bal).forEach(k=>{ nb[k] = Math.round(audit.bal[k]*100)/100; if (nb[k] > (nm[k]||0)) nm[k] = nb[k]; });
    psave(ps_pid,"bal",nb); psave(ps_pid,"max",nm);
    if (ps_pid===pid) { setBal(nb); setEnvMax(nm); }
    setAudit(null); setAuditDone(true);
  }

  function applyCoussin() {
    const v = parseInt(coussinInput) || 100000;
    psave(ps_pid, "coussin", v);
    if (ps_pid === pid) setCoussin(v);
    setCoussinApplied(true);
    setTimeout(() => setCoussinApplied(false), 1500);
  }

  const profileName = profiles.find(p=>p.id===ps_pid)?.name || "";

  function saveLang(code) {
    psave(ps_pid, "lang", code);
    if (ps_pid===pid) setLang(code);
    onClose(); setTimeout(()=>{}, 0); // re-open with fresh state not needed here
  }
  function saveCurrency(code) {
    psave(ps_pid, "currency", code);
    if (ps_pid===pid) { setCurrency(code); fmt=makeFmt(code); }
  }
  function savePreset(preset) {
    const s = { presetId:preset.id, alerte:preset.alerte, blocage:preset.blocage };
    psave(ps_pid, SEUILS_KEY, s);
    if (ps_pid===pid) setSeuils(s);
  }
  function saveCustom() {
    const s = { presetId:"custom", alerte:parseInt(custA)||60000, blocage:parseInt(custB)||25000 };
    psave(ps_pid, SEUILS_KEY, s);
    if (ps_pid===pid) setSeuils(s);
    setSeuilsApplied(true); setTimeout(()=>setSeuilsApplied(false),1500);
  }

  // Re-read from storage each render so UI reflects changes
  const cur_seuils = pload(ps_pid, SEUILS_KEY, { alerte:60000, blocage:25000 });
  const cur_lang   = pload(ps_pid, "lang", "fr");
  const cur_cur    = pload(ps_pid, "currency", "Ar");

  return (
    <div style={{position:"fixed",inset:0,background:T.bg,zIndex:400,display:"flex",flexDirection:"column",maxWidth:430,margin:"0 auto"}}>
      <div style={{padding:"52px 20px 20px",borderBottom:`1px solid ${T.border}`,display:"flex",justifyContent:"space-between",alignItems:"center"}}>
        <div style={{fontSize:18,fontWeight:800,color:T.text}}><IcText n="gear" size={18} gap={8}>{profileName}</IcText></div>
        <button onClick={onClose} style={{background:"none",border:"none",color:T.sub,fontSize:24,cursor:"pointer"}}>×</button>
      </div>
      <div style={{flex:1,overflowY:"auto",padding:"20px"}}>

        {/* THÈME */}
        <div style={{fontSize:10,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:10}}>APPARENCE</div>
        <div style={{display:"flex",gap:8,marginBottom:24}}>
          {[{id:true,label:"Sombre",desc:"Mode nuit"},{id:false,label:"Clair",desc:"Mode jour"}].map(opt=>{
            const active = T.isDark===opt.id;
            return (
              <button key={String(opt.id)} onClick={()=>{ if(ps_pid===pid) onToggleTheme(); }}
                style={{flex:1,padding:"12px 10px",borderRadius:12,border:`1.5px solid ${active?T.chipBg:T.border}`,background:active?T.card2:T.card,color:active?T.text:T.sub,fontSize:13,fontWeight:active?700:500,cursor:"pointer",textAlign:"center"}}>
                <div style={{fontSize:15,marginBottom:2}}>{opt.label}</div>
                <div style={{fontSize:10,color:T.sub}}>{opt.desc}</div>
              </button>
            );
          })}
        </div>

        {/* COUSSIN SÉCURITÉ */}
        <div style={{fontSize:10,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:10}}>COUSSIN DE SÉCURITÉ TRÉSORERIE</div>
        <div style={{background:T.card2,borderRadius:12,padding:"14px",border:`1px solid ${T.border}`,marginBottom:20}}>
          <div style={{fontSize:12,color:T.sub,marginBottom:10,lineHeight:1.5}}>
            Le bouton Urgence est bloqué tant que la Trésorerie est en dessous de ce montant.
          </div>
          <div style={{display:"flex",gap:8,alignItems:"center",marginBottom:10}}>
            <input type="number"
              value={coussinInput}
              onChange={e=>{ setCoussinInput(e.target.value); setCoussinApplied(false); }}
              style={{flex:1,padding:"10px 12px",borderRadius:10,border:`1px solid ${T.border}`,background:T.bg,color:T.text,fontSize:16,fontWeight:800,outline:"none"}}/>
            <span style={{fontSize:13,color:T.sub,fontWeight:600}}>{pload(ps_pid,"currency","Ar")}</span>
          </div>
          <button onClick={applyCoussin} style={{width:"100%",padding:"11px 0",borderRadius:10,border:"none",background:coussinApplied?T.isDark?"#34D399":"#16A34A":T.accent,color:coussinApplied?"#fff":T.accentBtn,fontSize:13,fontWeight:800,cursor:"pointer",transition:"all .2s"}}>
            {coussinApplied ? "✓ Appliqué !" : "Appliquer"}
          </button>
          <div style={{fontSize:11,color:T.sub,marginTop:8}}>Idéalement = 3 mois de dépenses de survie</div>
        </div>

        {/* SEUILS */}
        <div style={{fontSize:10,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:10}}>SEUILS D'ALERTE</div>
        <div style={{display:"flex",flexDirection:"column",gap:8,marginBottom:24}}>
          {SEUILS_PRESETS.filter(p=>p.id!=="custom").map(preset=>{
            const active = cur_seuils.presetId===preset.id;
            return (
              <button key={preset.id} onClick={()=>savePreset(preset)}
                style={{padding:"12px 14px",borderRadius:12,border:`1.5px solid ${active?T.chipBg:T.border}`,background:active?T.card2:T.card,cursor:"pointer",textAlign:"left"}}>
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:4}}>
                  <span style={{fontSize:13,fontWeight:700,color:active?T.accentText:T.text}}>{preset.label}</span>
                  {active&&<span style={{color:T.accentText,fontSize:12}}>✓</span>}
                </div>
                <div style={{fontSize:11,color:"#3A6040",marginBottom:6}}>{preset.desc}</div>
                <div style={{display:"flex",gap:12}}>
                  <span style={{fontSize:11,color:T.warn}}><Dot c="#FBBF24"/> {new Intl.NumberFormat("fr-FR").format(preset.alerte)}</span>
                  <span style={{fontSize:11,color:T.danger}}><Dot c="#F87171"/> {new Intl.NumberFormat("fr-FR").format(preset.blocage)}</span>
                </div>
              </button>
            );
          })}
          {/* Personnalisé */}
          <div style={{padding:"12px 14px",borderRadius:12,border:`1.5px solid ${cur_seuils.presetId==="custom"?T.accent:T.border}`,background:cur_seuils.presetId==="custom"?T.card2:T.card}}>
            <div style={{fontSize:13,fontWeight:700,color:cur_seuils.presetId==="custom"?T.accentText:T.text,marginBottom:10}}>Personnalisé</div>
            <div style={{display:"flex",gap:8,marginBottom:10}}>
              <div style={{flex:1}}>
                <div style={{fontSize:10,color:T.warn,fontWeight:700,marginBottom:4}}><IcText n="alert" size={11} gap={5}>ALERTE</IcText></div>
                <input type="number" value={custA} onChange={e=>setCustA(e.target.value)}
                  style={{width:"100%",padding:"8px 10px",borderRadius:8,border:`1px solid ${T.border}`,background:T.bg,color:T.text,fontSize:13,outline:"none"}}/>
              </div>
              <div style={{flex:1}}>
                <div style={{fontSize:10,color:T.danger,fontWeight:700,marginBottom:4}}><IcText n="alert" size={11} gap={5}>BLOCAGE</IcText></div>
                <input type="number" value={custB} onChange={e=>setCustB(e.target.value)}
                  style={{width:"100%",padding:"8px 10px",borderRadius:8,border:`1px solid ${T.border}`,background:T.bg,color:T.text,fontSize:13,outline:"none"}}/>
              </div>
            </div>
            <button onClick={saveCustom}
              style={{width:"100%",padding:"9px 0",borderRadius:8,border:"none",background:seuilsApplied?"#34D399":T.accent,color:seuilsApplied?"#020303":T.accentBtn,fontSize:13,fontWeight:800,cursor:"pointer",transition:"all .2s"}}>
              {seuilsApplied?"Seuils mis à jour !":"Appliquer"}
            </button>
          </div>
        </div>

        {/* DEVISE */}
        <div style={{fontSize:10,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:10}}>DEVISE</div>
        <div style={{display:"flex",flexDirection:"column",gap:6}}>
          {CURRENCIES.map(c=>{
            const active = cur_cur===c.code;
            return (
              <button key={c.code} onClick={()=>saveCurrency(c.code)}
                style={{padding:"12px 16px",borderRadius:12,border:`1.5px solid ${active?T.chipBg:T.border}`,background:active?T.card2:T.card,color:active?"#B4FF00":T.text,fontSize:13,fontWeight:active?700:500,cursor:"pointer",textAlign:"left",display:"flex",justifyContent:"space-between"}}>
                {c.label}{active&&<span style={{color:T.accentText}}>✓</span>}
              </button>
            );
          })}
        </div>

        {/* VÉRIFIER LES SOLDES */}
        <div style={{fontSize:10,color:T.sub,fontWeight:700,letterSpacing:1.5,margin:"24px 0 10px"}}>VÉRIFIER LES SOLDES</div>
        <div style={{background:T.card2,borderRadius:12,padding:14,border:`1px solid ${T.border}`}}>
          <div style={{fontSize:12,color:T.sub,lineHeight:1.6,marginBottom:12}}>
            Compare les soldes affichés avec ce que donne l'historique des transactions. Utile si un chiffre te semble faux.
          </div>
          <button onClick={runAudit} style={{width:"100%",padding:"11px 0",borderRadius:10,border:`1px solid ${T.border}`,background:"none",color:T.text,fontSize:13,fontWeight:700,cursor:"pointer"}}>Vérifier maintenant</button>
          {auditDone && <div style={{fontSize:12,color:T.accentText,marginTop:10,fontWeight:700}}>✓ Soldes corrigés d'après l'historique.</div>}
          {audit && (
            <div style={{marginTop:12}}>
              <div style={{display:"flex",fontSize:10,color:T.sub,fontWeight:700,letterSpacing:1,paddingBottom:6,borderBottom:`1px solid ${T.border}`}}>
                <span style={{flex:1}}>ENVELOPPE</span><span style={{width:92,textAlign:"right"}}>AFFICHÉ</span><span style={{width:92,textAlign:"right"}}>HISTORIQUE</span>
              </div>
              {audit.rows.map(r=>(
                <div key={r.id} style={{display:"flex",alignItems:"center",fontSize:13,padding:"7px 0",borderBottom:`1px solid ${T.border}`,color:r.shown===r.calc?T.sub:T.warn,fontWeight:r.shown===r.calc?500:800}}>
                  <span style={{flex:1,minWidth:0,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{r.label}</span>
                  <span style={{width:92,textAlign:"right"}}>{fmt(r.shown)}</span>
                  <span style={{width:92,textAlign:"right"}}>{fmt(r.calc)}</span>
                </div>
              ))}
              {audit.diff ? (
                <>
                  <div style={{fontSize:12,color:T.sub,lineHeight:1.6,margin:"12px 0"}}>
                    Les lignes en jaune diffèrent. Si la colonne « Historique » te semble juste, corrige : les soldes affichés seront remplacés par ces chiffres.
                  </div>
                  <button onClick={applyAudit} style={{width:"100%",padding:"11px 0",borderRadius:10,border:"none",background:T.accent,color:T.accentBtn,fontSize:13,fontWeight:800,cursor:"pointer"}}>Corriger d'après l'historique</button>
                </>
              ) : (
                <div style={{fontSize:12,color:T.accentText,marginTop:12,fontWeight:700}}>✓ Tout concorde avec l'historique.</div>
              )}
            </div>
          )}
        </div>
      </div>
      <div style={{padding:"16px 20px 32px"}}>
        <button onClick={onClose} style={{width:"100%",padding:"13px 0",borderRadius:14,border:"none",background:T.accent,color:T.accentBtn,fontSize:15,fontWeight:800,cursor:"pointer"}}>
          Fermer
        </button>
      </div>
    </div>
  );
}


// ─── OVERDRAFT MODAL ──────────────────────────────────────────────────────────
// Solde insuffisant : jamais de solde négatif. Le manque est soit payé par une autre enveloppe,
// soit emprunté (dette suivie à part, qui ne touche pas les soldes des enveloppes).
function OverdraftModal({ overdraft, envelopes, bal, fmt, onCancel, onConfirm }) {
  const { envId, envLabel, currentBal, amt, shortage } = overdraft;
  const [selectedFallback, setSelectedFallback] = useState(null);
  const [lender, setLender] = useState("");
  const fallbackEnvs = envelopes.filter(e=>e.id!==envId&&e.id!=="tresorerie"&&(bal[e.id]||0)>0);
  const fbEnv = selectedFallback ? envelopes.find(e=>e.id===selectedFallback) : null;
  const sp = splitPayment(amt, currentBal, selectedFallback?(bal[selectedFallback]||0):0);
  const row = (label, value, color) => (
    <div style={{display:"flex",justifyContent:"space-between",marginBottom:6}}>
      <span style={{fontSize:12,color:T.sub}}>{label}</span>
      <span style={{fontSize:13,fontWeight:700,color:color||T.text}}>{fmt(value)}</span>
    </div>
  );

  return (
    <div style={{position:"fixed",inset:0,background:"rgba(2,3,3,0.96)",zIndex:900,display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"flex-end",padding:"0 0 32px"}}>
      <div style={{width:"100%",maxWidth:430,maxHeight:"92vh",overflowY:"auto",background:T.card,borderRadius:"20px 20px 0 0",border:`1px solid ${T.border}`,padding:"24px 20px 8px"}}>

        <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:16}}>
          <span style={{color:T.danger,display:"inline-flex"}}><Ic n="alert" size={24}/></span>
          <div>
            <div style={{fontSize:16,fontWeight:800,color:T.danger}}>Solde insuffisant</div>
            <div style={{fontSize:12,color:T.sub}}>{envLabel} — {fmt(Math.max(0,currentBal))} disponible</div>
          </div>
        </div>

        <div style={{background:T.card2,borderRadius:12,padding:"12px 14px",marginBottom:16}}>
          {row("Dépense", amt)}
          {row(`Solde ${envLabel}`, Math.max(0,currentBal))}
          <div style={{borderTop:`1px solid ${T.border}`,paddingTop:6,display:"flex",justifyContent:"space-between"}}>
            <span style={{fontSize:12,color:T.sub}}>Manque</span>
            <span style={{fontSize:14,fontWeight:800,color:T.danger}}>{fmt(shortage)}</span>
          </div>
        </div>

        {fallbackEnvs.length>0&&(
          <>
            <div style={{fontSize:11,fontWeight:700,color:T.sub,letterSpacing:1.5,marginBottom:10}}>
              PAYER AVEC UNE AUTRE ENVELOPPE (FACULTATIF)
            </div>
            <div style={{display:"flex",flexDirection:"column",gap:8,marginBottom:16}}>
              {fallbackEnvs.map(e=>{
                const active = selectedFallback===e.id;
                return (
                  <button key={e.id} onClick={()=>setSelectedFallback(active?null:e.id)}
                    style={{padding:"11px 14px",borderRadius:12,border:`1.5px solid ${active?e.color:T.border}`,background:active?T.card2:T.bg,cursor:"pointer",textAlign:"left",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                    <div style={{display:"flex",alignItems:"center",gap:8}}>
                      <div style={{width:8,height:8,borderRadius:"50%",background:e.color}}/>
                      <span style={{fontSize:13,fontWeight:700,color:active?envTextColor(e.color):T.text}}>{e.label}</span>
                    </div>
                    <span style={{fontSize:12,fontWeight:700,color:active?envTextColor(e.color):T.sub}}>{fmt(bal[e.id]||0)}</span>
                  </button>
                );
              })}
            </div>
          </>
        )}

        <div style={{background:T.card2,borderRadius:12,padding:"10px 14px",marginBottom:16,border:`1px solid ${T.border}`}}>
          <div style={{fontSize:11,fontWeight:700,color:T.sub,letterSpacing:1.5,marginBottom:8}}>RÉPARTITION</div>
          {sp.fallbackCovered>0&&row(`${fbEnv?.label||"Autre enveloppe"} paie`, sp.fallbackCovered)}
          {sp.baseCovered>0&&row(`${envLabel} paie`, sp.baseCovered)}
          {sp.borrowed>0&&row("Emprunté (dette)", sp.borrowed, T.danger)}
        </div>

        {sp.borrowed>0&&(
          <input value={lender} onChange={e=>setLender(e.target.value)} placeholder="Emprunté à qui ? (facultatif)"
            style={{width:"100%",boxSizing:"border-box",padding:"11px 14px",borderRadius:12,border:`1px solid ${T.border}`,background:T.bg,color:T.text,fontSize:14,marginBottom:16,outline:"none"}}/>
        )}

        <div style={{display:"flex",gap:10,paddingBottom:8}}>
          <button onClick={onCancel}
            style={{flex:1,padding:"13px 0",borderRadius:12,border:`1px solid ${T.border}`,background:"none",color:T.sub,fontSize:14,fontWeight:700,cursor:"pointer"}}>
            Annuler
          </button>
          <button onClick={()=>onConfirm(selectedFallback, lender.trim())}
            style={{flex:2,padding:"13px 0",borderRadius:12,border:"none",background:"#F87171",color:"#020303",fontSize:14,fontWeight:800,cursor:"pointer"}}>
            {sp.borrowed>0?`Emprunter ${fmt(sp.borrowed)}`:"Confirmer"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── REPAY MODAL (remboursement d'une dette) ─────────────────────────────────
function RepayModal({ debt, envelopes, bal, fmt, onCancel, onConfirm }) {
  const [amount, setAmount] = useState(String(debt.left));
  const [envId, setEnvId] = useState(null);
  const a = parseFloat(amount)||0;
  const okAmount = a>0 && a<=debt.left+0.5;
  const envs = envelopes.filter(e=>e.id!=="tresorerie"&&(bal[e.id]||0)>0);
  const okEnv = envId && (bal[envId]||0) >= a;
  return (
    <div style={{position:"fixed",inset:0,background:"rgba(2,3,3,0.96)",zIndex:900,display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"flex-end",padding:"0 0 32px"}}>
      <div style={{width:"100%",maxWidth:430,maxHeight:"92vh",overflowY:"auto",background:T.card,borderRadius:"20px 20px 0 0",border:`1px solid ${T.border}`,padding:"24px 20px 8px"}}>
        <div style={{fontSize:16,fontWeight:800,color:T.text,marginBottom:2}}>Rembourser</div>
        <div style={{fontSize:12,color:T.sub,marginBottom:16}}>
          {debt.tx.lender||"Emprunt"} — reste {fmt(debt.left)}
        </div>
        <div style={{fontSize:11,fontWeight:700,color:T.sub,letterSpacing:1.5,marginBottom:8}}>MONTANT</div>
        <input value={amount} onChange={e=>setAmount(e.target.value.replace(/[^0-9.]/g,""))} inputMode="decimal"
          style={{width:"100%",boxSizing:"border-box",padding:"11px 14px",borderRadius:12,border:`1px solid ${okAmount?T.border:"#F87171"}`,background:T.bg,color:T.text,fontSize:16,fontWeight:700,marginBottom:16,outline:"none"}}/>
        <div style={{fontSize:11,fontWeight:700,color:T.sub,letterSpacing:1.5,marginBottom:8}}>PAYER AVEC</div>
        <div style={{display:"flex",flexDirection:"column",gap:8,marginBottom:16}}>
          {envs.length===0&&<div style={{fontSize:12,color:T.sub}}>Aucune enveloppe n'a de solde.</div>}
          {envs.map(e=>{
            const active=envId===e.id;
            const enough=(bal[e.id]||0)>=a;
            return (
              <button key={e.id} onClick={()=>enough&&setEnvId(active?null:e.id)}
                style={{padding:"11px 14px",borderRadius:12,border:`1.5px solid ${active?e.color:T.border}`,background:active?T.card2:T.bg,cursor:enough?"pointer":"not-allowed",opacity:enough?1:0.45,textAlign:"left",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                <div style={{display:"flex",alignItems:"center",gap:8}}>
                  <div style={{width:8,height:8,borderRadius:"50%",background:e.color}}/>
                  <span style={{fontSize:13,fontWeight:700,color:active?envTextColor(e.color):T.text}}>{e.label}</span>
                </div>
                <span style={{fontSize:12,fontWeight:700,color:active?envTextColor(e.color):T.sub}}>{fmt(bal[e.id]||0)}</span>
              </button>
            );
          })}
        </div>
        <div style={{display:"flex",gap:10,paddingBottom:8}}>
          <button onClick={onCancel}
            style={{flex:1,padding:"13px 0",borderRadius:12,border:`1px solid ${T.border}`,background:"none",color:T.sub,fontSize:14,fontWeight:700,cursor:"pointer"}}>
            Annuler
          </button>
          <button disabled={!okAmount||!okEnv} onClick={()=>onConfirm(Math.round(a*100)/100, envId)}
            style={{flex:2,padding:"13px 0",borderRadius:12,border:"none",background:okAmount&&okEnv?T.accent:T.muted,color:okAmount&&okEnv?T.accentBtn:T.sub,fontSize:14,fontWeight:800,cursor:okAmount&&okEnv?"pointer":"not-allowed"}}>
            Rembourser {okAmount?fmt(a):""}
          </button>
        </div>
      </div>
    </div>
  );
}


// ─── ADD / EDIT DEBT MODAL (dette ancienne, sans lien avec les enveloppes) ────
// Dette déjà dépensée avant l'app : aucun solde ne bouge, rien dans l'Historique ni les dépenses.
function AddDebtModal({ debt, fmt, onCancel, onConfirm }) {
  const editing = !!debt;
  const [amount, setAmount] = useState(editing?String(debt.tx.amount):"");
  const [lender, setLender] = useState(editing?(debt.tx.lender||""):"");
  const [label, setLabel] = useState(editing?(debt.tx.label||""):"");
  const a = parseFloat(amount)||0;
  const paid = editing?debt.paid:0;
  const ok = a>0 && a>=paid;
  const inp = {width:"100%",boxSizing:"border-box",padding:"11px 14px",borderRadius:12,border:`1px solid ${T.border}`,background:T.bg,color:T.text,fontSize:14,marginBottom:14,outline:"none"};
  const cap = {fontSize:11,fontWeight:700,color:T.sub,letterSpacing:1.5,marginBottom:8};
  return (
    <div style={{position:"fixed",inset:0,background:"rgba(2,3,3,0.96)",zIndex:900,display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"flex-end",padding:"0 0 32px"}}>
      <div style={{width:"100%",maxWidth:430,maxHeight:"92vh",overflowY:"auto",background:T.card,borderRadius:"20px 20px 0 0",border:`1px solid ${T.border}`,padding:"24px 20px 8px"}}>
        <div style={{fontSize:16,fontWeight:800,color:T.text,marginBottom:2}}>{editing?"Corriger la dette":"Ajouter une dette"}</div>
        <div style={{fontSize:12,color:T.sub,marginBottom:16}}>Une dette déjà dépensée, à rembourser. Aucune enveloppe n'est touchée.</div>
        <div style={cap}>MONTANT DÛ</div>
        <input value={amount} onChange={e=>setAmount(e.target.value.replace(/[^0-9.]/g,""))} inputMode="decimal" placeholder="0" style={{...inp,fontSize:16,fontWeight:700,marginBottom:paid>0&&a<paid?6:14,borderColor:ok||!amount?T.border:"#F87171"}}/>
        {paid>0&&<div style={{fontSize:11,color:T.sub,marginBottom:14}}>Déjà remboursé : {fmt(paid)} — le montant ne peut pas être plus bas.</div>}
        <div style={cap}>À QUI</div>
        <input value={lender} onChange={e=>setLender(e.target.value)} placeholder="Nom" style={inp}/>
        <div style={cap}>NOTE (FACULTATIF)</div>
        <input value={label} onChange={e=>setLabel(e.target.value)} placeholder="Ex : avance loyer" style={inp}/>
        <div style={{display:"flex",gap:10,paddingBottom:8}}>
          <button onClick={onCancel}
            style={{flex:1,padding:"13px 0",borderRadius:12,border:`1px solid ${T.border}`,background:"none",color:T.sub,fontSize:14,fontWeight:700,cursor:"pointer"}}>
            Annuler
          </button>
          <button disabled={!ok} onClick={()=>onConfirm(Math.round(a*100)/100, lender.trim(), label.trim())}
            style={{flex:2,padding:"13px 0",borderRadius:12,border:"none",background:ok?T.accent:T.muted,color:ok?T.accentBtn:T.sub,fontSize:14,fontWeight:800,cursor:ok?"pointer":"not-allowed"}}>
            {editing?"Enregistrer":"Ajouter"} {a>0?fmt(a):""}
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── CLOUD SCREEN (connexion + synchro) ───────────────────────────────────────
function CloudScreen({ cloud, profiles, onSync, onJoined, onClose }) {
  const [email, setEmail] = useState("");
  const [pwd, setPwd]     = useState("");
  const [mode, setMode]   = useState("login"); // "login" | "signup"
  const [busy, setBusy]   = useState(false);
  const [msg, setMsg]     = useState("");

  // ── Partage de profils ──
  const ownProfiles = (profiles||[]).filter(p=>!isShared(p.id));
  const [shareId, setShareId]     = useState("");
  const sid = ownProfiles.some(p=>p.id===shareId) ? shareId : (ownProfiles[0]?.id || "");
  const [code, setCode]           = useState("");
  const [members, setMembers]     = useState(null);
  const [shareBusy, setShareBusy] = useState(false);
  const [shareMsg, setShareMsg]   = useState("");
  const [copied, setCopied]       = useState(false);
  const [joinCode, setJoinCode]   = useState("");
  const [joinBusy, setJoinBusy]   = useState(false);
  const [joinMsg, setJoinMsg]     = useState("");

  const shareErr = (e) => {
    const m = String(e?.message || "");
    return /invalid_code/.test(m) ? "Code invalide, expiré ou déjà utilisé."
      : /own_profile/.test(m) ? "C'est déjà ton propre profil."
      : /profile_not_found/.test(m) ? "Ce profil n'est pas encore envoyé en ligne. Vérifie ta connexion, attends quelques secondes puis réessaie."
      : /not_authenticated/.test(m) ? "Connecte-toi d'abord."
      : /fetch|network|load failed/i.test(m) ? "Pas de connexion internet."
      : (m || "Erreur");
  };

  useEffect(()=>{
    setCode(""); setCopied(false); setShareMsg(""); setMembers(null);
    if (!cloud.user || !sid) return;
    let alive = true;
    listMembers(sid).then(m=>{ if(alive) setMembers(m); }).catch(()=>{});
    return ()=>{ alive = false; };
  },[sid, cloud.user?.id]);

  async function genCode() {
    if (!sid) return;
    setShareBusy(true); setShareMsg(""); setCopied(false);
    try {
      await onSync();                       // le profil doit exister en ligne avant d'être partagé
      setCode(await createInvite(sid));
      setMembers(await listMembers(sid));
    } catch (e) { setShareMsg(shareErr(e)); }
    setShareBusy(false);
  }
  async function copyCode() {
    try { await navigator.clipboard.writeText(formatCode(code)); setCopied(true); }
    catch { setShareMsg("Copie impossible : recopie le code à la main."); }
  }
  async function dropMember(userId) {
    setShareBusy(true); setShareMsg("");
    try { await removeMember(sid, userId); setMembers(await listMembers(sid)); }
    catch (e) { setShareMsg(shareErr(e)); }
    setShareBusy(false);
  }
  async function join() {
    if (joinCode.replace(/[^0-9a-fA-F]/g,"").length < 12) { setJoinMsg("Le code a 12 caractères (ex. a8ab-4bec-b71d)."); return; }
    setJoinBusy(true); setJoinMsg("");
    try {
      const localId = await joinWithCode(joinCode.trim());
      const has = () => load("sf_profiles", []).some(p=>p.id===localId);
      for (let i = 0; i < 3 && !has(); i++) { await onSync(); if (!has()) await new Promise(r=>setTimeout(r,500)); }
      if (!has()) { setJoinMsg("Profil rejoint, mais la synchro a échoué. Appuie sur « Synchroniser maintenant »."); }
      else { setJoinCode(""); onJoined(localId); }
    } catch (e) { setJoinMsg(shareErr(e)); }
    setJoinBusy(false);
  }

  const field = { width:"100%", padding:"13px 14px", borderRadius:12, border:`1px solid ${T.border}`, background:T.card, color:T.text, fontSize:15, outline:"none", boxSizing:"border-box", marginBottom:10 };

  async function submit() {
    if (!email.trim() || pwd.length < 6) { setMsg("Entre un email valide et un mot de passe de 6 caractères minimum."); return; }
    setBusy(true); setMsg("");
    try {
      if (mode === "signup") {
        const { data, error } = await supabase.auth.signUp({ email: email.trim(), password: pwd });
        if (error) throw error;
        if (!data.session) setMsg("Compte créé. Ouvre l'email de confirmation, puis reviens te connecter.");
      } else {
        const { error } = await supabase.auth.signInWithPassword({ email: email.trim(), password: pwd });
        if (error) throw error;
      }
    } catch (e) {
      const m = String(e?.message || "");
      setMsg(/invalid login/i.test(m) ? "Email ou mot de passe incorrect."
        : /already registered/i.test(m) ? "Cet email a déjà un compte — passe sur « Se connecter »."
        : /confirm/i.test(m) ? "Confirme d'abord ton email (lien reçu par mail)."
        : /fetch|network/i.test(m) ? "Pas de connexion internet."
        : m);
    }
    setBusy(false);
  }

  async function doSignOut() {
    await supabase.auth.signOut();
    resetSyncState();
  }

  const statusLabel = cloud.status === "syncing" ? "Synchronisation…"
    : cloud.status === "offline" ? "Hors ligne"
    : cloud.status === "error" ? "Erreur de synchronisation"
    : cloud.lastAt ? "À jour" : "En attente";
  const statusColor = cloud.status === "error" ? T.danger : cloud.status === "offline" ? T.warn : T.accentText;
  const lastTxt = cloud.lastAt ? new Date(cloud.lastAt).toLocaleTimeString("fr-FR", { hour:"2-digit", minute:"2-digit" }) : "—";

  const primaryBtn = { width:"100%", padding:"14px 0", borderRadius:14, border:"none", background:T.accent, color:T.accentBtn, fontSize:15, fontWeight:800, cursor:"pointer", marginBottom:10 };
  const ghostBtn   = { width:"100%", padding:"13px 0", borderRadius:14, border:`1px solid ${T.border}`, background:"none", color:T.sub, fontSize:14, fontWeight:700, cursor:"pointer", marginBottom:10 };

  return (
    <div style={{position:"fixed",inset:0,background:T.bg,zIndex:1500,overflowY:"auto",fontFamily:"'Space Grotesk','Inter',-apple-system,sans-serif"}}>
      <div style={{maxWidth:430,margin:"0 auto",padding:"56px 24px 40px"}}>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:8}}>
          <div style={{fontSize:24,fontWeight:800,color:T.text}}><IcText n="cloud" size={22} gap={8}>Sauvegarde en ligne</IcText></div>
          <button onClick={onClose} style={{background:"none",border:"none",color:T.sub,fontSize:26,cursor:"pointer"}}>×</button>
        </div>

        {cloud.user ? (
          <>
            <div style={{fontSize:13,color:T.sub,marginBottom:20}}>Connecté : <span style={{color:T.text,fontWeight:700}}>{cloud.user.email}</span></div>

            <div style={{background:T.card,border:`1px solid ${T.border}`,borderRadius:14,padding:"14px 16px",marginBottom:16}}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                <span style={{fontSize:14,fontWeight:700,color:statusColor}}>{statusLabel}</span>
                <span style={{fontSize:12,color:T.sub}}>Dernière synchro : {lastTxt}</span>
              </div>
              {cloud.msg && <div style={{fontSize:12,color:T.sub,marginTop:8,lineHeight:1.5}}>{cloud.msg}</div>}
            </div>

            <div style={{fontSize:12,color:T.sub,lineHeight:1.6,marginBottom:20}}>
              Tes données restent aussi sur cet appareil : l'app marche sans connexion et se synchronise dès que le réseau revient. Sur un autre appareil, connecte-toi avec le même compte pour retrouver tes profils.
            </div>

            <button onClick={onSync} disabled={cloud.status==="syncing"} style={{...primaryBtn,opacity:cloud.status==="syncing"?0.6:1}}>Synchroniser maintenant</button>

            {/* ── Partager un profil ── */}
            <div style={{background:T.card,border:`1px solid ${T.border}`,borderRadius:14,padding:16,marginTop:6,marginBottom:16}}>
              <div style={{fontSize:14,fontWeight:800,color:T.text,marginBottom:4}}><IcText n="users" size={16}>Partager un profil</IcText></div>
              <div style={{fontSize:12,color:T.sub,lineHeight:1.6,marginBottom:12}}>
                La personne ne verra que ce profil, jamais les autres. Elle crée son propre compte, puis saisit le code.
              </div>
              {ownProfiles.length>0 ? (
                <>
                  <select value={sid} onChange={e=>setShareId(e.target.value)} style={field}>
                    {ownProfiles.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                  <button onClick={genCode} disabled={shareBusy} style={{...primaryBtn,marginBottom:0,opacity:shareBusy?0.6:1}}>
                    {shareBusy ? "…" : "Générer un code d'invitation"}
                  </button>
                  {code && (
                    <div style={{textAlign:"center",padding:"14px 10px",borderRadius:12,background:T.card2,border:`1px solid ${T.accent}60`,marginTop:12}}>
                      <div style={{fontSize:26,fontWeight:800,letterSpacing:3,color:T.accentText,fontFamily:"monospace"}}>{formatCode(code)}</div>
                      <div style={{fontSize:11,color:T.sub,marginTop:6}}>Valable 48 h · utilisable une seule fois</div>
                      <button onClick={copyCode} style={{...ghostBtn,marginTop:10,marginBottom:0}}>{copied?"✓ Copié":"Copier le code"}</button>
                    </div>
                  )}
                  {members && members.length>0 && (
                    <div style={{marginTop:14}}>
                      <div style={{fontSize:10,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:6}}>ONT ACCÈS À CE PROFIL</div>
                      {members.map(m=>(
                        <div key={m.user_id} style={{display:"flex",alignItems:"center",justifyContent:"space-between",gap:10,padding:"8px 0",borderTop:`1px solid ${T.border}`}}>
                          <span style={{fontSize:13,color:T.text,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",minWidth:0}}>{m.email}</span>
                          <button onClick={()=>dropMember(m.user_id)} disabled={shareBusy} style={{background:"none",border:"1px solid #F8717140",color:T.danger,borderRadius:10,padding:"6px 12px",fontSize:12,fontWeight:700,cursor:"pointer",flexShrink:0}}>Retirer</button>
                        </div>
                      ))}
                    </div>
                  )}
                  {shareMsg && <div style={{fontSize:12,color:T.danger,marginTop:10,lineHeight:1.5}}>{shareMsg}</div>}
                </>
              ) : (
                <div style={{fontSize:12,color:T.sub}}>Aucun profil à toi à partager pour l'instant.</div>
              )}
            </div>

            {/* ── Rejoindre un profil partagé ── */}
            <div style={{background:T.card,border:`1px solid ${T.border}`,borderRadius:14,padding:16,marginBottom:16}}>
              <div style={{fontSize:14,fontWeight:800,color:T.text,marginBottom:4}}><IcText n="key" size={16}>Rejoindre un profil partagé</IcText></div>
              <div style={{fontSize:12,color:T.sub,lineHeight:1.6,marginBottom:12}}>
                Saisis le code reçu : le profil s'ajoute à tes profils. Pour le quitter plus tard : Profils → ×.
              </div>
              <input value={joinCode} onChange={e=>setJoinCode(e.target.value)} placeholder="a8ab-4bec-b71d" autoCapitalize="none" autoCorrect="off" spellCheck={false}
                onKeyDown={e=>{ if(e.key==="Enter") join(); }}
                style={{...field,fontFamily:"monospace",letterSpacing:2}}/>
              <button onClick={join} disabled={joinBusy} style={{...primaryBtn,marginBottom:0,opacity:joinBusy?0.6:1}}>{joinBusy ? "…" : "Rejoindre"}</button>
              {joinMsg && <div style={{fontSize:12,color:T.danger,marginTop:10,lineHeight:1.5}}>{joinMsg}</div>}
            </div>

            <button onClick={onClose} style={ghostBtn}>Fermer</button>
            <button onClick={doSignOut} style={{...ghostBtn,color:T.danger,border:"1px solid #F8717140",marginBottom:6}}>Se déconnecter</button>
            <div style={{fontSize:11,color:T.sub,lineHeight:1.5}}>
              Tes données restent sur cet appareil. Si quelqu'un se connecte ensuite avec un autre compte sur ce même téléphone, elles seraient envoyées sur son compte.
            </div>
          </>
        ) : (
          <>
            <div style={{fontSize:13,color:T.sub,marginBottom:20,lineHeight:1.6}}>
              Sauvegarde tes profils en ligne et retrouve-les sur tous tes appareils avec le même compte.
            </div>

            <div style={{display:"flex",background:T.card2,borderRadius:12,padding:3,marginBottom:16}}>
              {[["login","Se connecter"],["signup","Créer un compte"]].map(([id,lbl])=>(
                <button key={id} onClick={()=>{ setMode(id); setMsg(""); }} style={{flex:1,padding:"9px 0",borderRadius:10,border:"none",cursor:"pointer",background:mode===id?T.accent:"transparent",color:mode===id?T.accentBtn:T.sub,fontSize:13,fontWeight:700}}>{lbl}</button>
              ))}
            </div>

            <input type="email" value={email} onChange={e=>setEmail(e.target.value)} placeholder="Email" autoCapitalize="none" autoComplete="email" style={field}/>
            <input type="password" value={pwd} onChange={e=>setPwd(e.target.value)} placeholder="Mot de passe (6 caractères min.)" autoComplete={mode==="signup"?"new-password":"current-password"} style={field}
              onKeyDown={e=>{ if(e.key==="Enter") submit(); }}/>

            {msg && <div style={{fontSize:12,color:/créé|Ouvre/.test(msg)?T.accentText:T.danger,marginBottom:12,lineHeight:1.5}}>{msg}</div>}

            <button onClick={submit} disabled={busy} style={{...primaryBtn,opacity:busy?0.6:1}}>
              {busy ? "…" : mode==="signup" ? "Créer mon compte" : "Me connecter"}
            </button>
            <button onClick={onClose} style={ghostBtn}>Continuer sans compte</button>
          </>
        )}
      </div>
    </div>
  );
}

export default function App() {
  const isDesktop = useIsDesktop();
  const [unlocked, setUnlocked] = useState(() => load(UNLOCKED_KEY, false));
  const [showChangePin, setShowChangePin] = useState(false);

  // ── Theme ────────────────────────────────────────────────────────────────────
  const [isDark, setIsDark] = useState(() => load(THEME_KEY, true));
  T = isDark ? DARK_THEME : LIGHT_THEME; // update global reference each render
  function toggleTheme() {
    const next = !isDark;
    setIsDark(next);
    save(THEME_KEY, next);
  }

  const [swStatus, setSwStatus] = useState("checking");
  const [swDebug, setSwDebug] = useState(null);

  useEffect(() => {
    if (!("serviceWorker" in navigator)) { setSwStatus("unsupported"); return; }
    navigator.serviceWorker.getRegistration().then(reg => {
      if (!reg) { setSwStatus("not-registered"); return; }
      if (reg.active) setSwStatus("active");
      else if (reg.installing) setSwStatus("installing");
      else if (reg.waiting) setSwStatus("waiting");
      else setSwStatus("registered-no-worker");
      setSwDebug({
        scope: reg.scope,
        active: !!reg.active,
        installing: !!reg.installing,
        waiting: !!reg.waiting,
      });
    }).catch(err => setSwStatus("error: " + err.message));

    if (navigator.serviceWorker) {
      caches.keys().then(keys => {
        setSwDebug(d => ({ ...(d||{}), cacheNames: keys }));
      });
    }
  }, []);

  // ── Profile system ──────────────────────────────────────────────────────────
  const [profiles,setProfiles]  = useState(()=>load("sf_profiles",DEFAULT_PROFILES));
  const [activeId,setActiveId]  = useState(()=>load("sf_active","default"));
  const [showProfiles,setShowP] = useState(false);
  const [newPName,setNPN]       = useState("");
  const [profileSettings,setProfSettings] = useState(null); // { profileId } | null

  const pid = activeId; // shorthand
  const activeProfile = profiles.find(p=>p.id===pid)||profiles[0];

  // ── Onboarding ──────────────────────────────────────────────────────────────
  // null = no onboarding, { profileId, prefillName } = onboarding in progress
  const [onboarding, setOnboarding] = useState(()=>{
    // Un profil est déjà configuré (ex. profil partagé rejoint avec un code) : pas d'onboarding
    if (load("sf_profiles",DEFAULT_PROFILES).some(p=>load(`sf_ob_${p.id}`,false))) return null;
    // Trigger onboarding for default profile if it has never been configured
    const defaultConfigured = load("sf_ob_default", false);
    if (!defaultConfigured) return { profileId:"default", prefillName:"" };
    return null;
  });

  // ── Language per profile ─────────────────────────────────────────────────────
  const [lang, setLang] = useState(()=>pload(pid,"lang","fr"));
  useEffect(()=>{ psave(pid,"lang",lang); },[lang,pid]);

  // ── Currency per profile ─────────────────────────────────────────────────────
  const [currency, setCurrency] = useState(()=>pload(pid,"currency","Ar"));
  // Keep global fmt in sync with active profile currency
  fmt = makeFmt(currency);
  useEffect(()=>{ psave(pid,"currency",currency); },[currency,pid]);

  // ── Seuils per profile ───────────────────────────────────────────────────────
  const [seuils, setSeuils] = useState(()=>pload(pid, SEUILS_KEY, { alerte:60000, blocage:25000 }));
  SEUILS = seuils; // keep global in sync
  useEffect(()=>{ psave(pid, SEUILS_KEY, seuils); SEUILS=seuils; },[seuils,pid]);

  // ── Per-profile state (reloaded when profile switches) ──────────────────────
  const [tab,setTab]           = useState("home");
  const [txs,setTxs]           = useState(()=>pload(pid,"txs",[]));
  const [bal,setBal]           = useState(()=>pload(pid,"bal",{survie:0,tresorerie:0,operationnel:0,differable:0}));
  const [envelopes,setEnv]     = useState(()=>{
    const envs = pload(pid,"env",DEFAULT_ENVELOPES);
    const TRES = { id:"tresorerie", label:"Trésorerie", color:"#B4FF00", bg:"#141005", system:true };
    // Re-inject tresorerie if it was deleted, always enforce system flag
    const hasTres = envs.some(e=>e.id==="tresorerie");
    const restored = hasTres ? envs : [TRES, ...envs];
    return restored.map(e=>e.id==="tresorerie"?{...e,system:true}:e);
  });
  const [subcats,setSub]       = useState(()=>pload(pid,"sub",DEFAULT_SUBCATS));
  const [incomeRules,setIR]    = useState(()=>pload(pid,"ir",DEFAULT_INCOME_RULES));
  const [envMax,setEnvMax]     = useState(()=>pload(pid,"max",{}));
  const [sinkFunds,setSF]      = useState(()=>pload(pid,"sinks",[]));

  // Add form
  const [addMode,setAddMode]   = useState("expense");
  const [amount,setAmount]     = useState("");
  // ── Button feedbacks ────────────────────────────────────────────────────────
  const [submitFeedback, setSubmitFeedback] = useState(false);
  const [payFeedback, setPayFeedback]       = useState(null); // re.id
  const [sfAddFeedback, setSFAddFeedback]   = useState(null); // fund.id
  const [sfUseFeedback, setSFUseFeedback]   = useState(null); // fund.id
  const [addRecurFeedback, setARF]          = useState(false);
  const [addEnvFeedback, setAEF]            = useState(false);
  const [addScFeedback, setASCF]            = useState(false);
  const [addIRFeedback, setAIRF]            = useState(false);
  function fbFlash(setter, val=true, dur=1500) { setter(val); setTimeout(()=>setter(false), dur); }
  const [incomeType,setIT]     = useState("prestation");

  // Keep incomeType pointing to a valid, existing income rule at all times.
  // Prevents crash when the previously selected type was deleted.
  useEffect(() => {
    if (!incomeRules[incomeType]) {
      const firstKey = Object.keys(incomeRules)[0];
      if (firstKey) setIT(firstKey);
    }
  }, [incomeRules, incomeType]);
  const [subcatId,setScId]     = useState(DEFAULT_SUBCATS[0].id);
  const [label,setLabel]       = useState("");
  const [note,setNote]         = useState("");
  const [showNote,setShowNote] = useState(false);
  const [recur,setRecur]       = useState("none");
  const [resetBars,setResetBars] = useState(false); // revenu : remettre à 100 % les barres des enveloppes concernées
  const [txDate,setTxDate]     = useState(new Date().toISOString().slice(0,10));

  // Category manager
  const [newEnvLabel,setNEL]   = useState("");
  const [newEnvColor,setNEC]   = useState("#B4FF00");
  const [newScLabel,setNSL]    = useState("");
  const [newScEnv,setNSE]      = useState("");
  const [editingEnv,setEEv]    = useState(null);
  const [editingLabel,setEL]   = useState("");
  const [editingProfile,setEP] = useState(null);
  const [editingPName,setEPN]  = useState("");
  const [editingSubcat,setESC] = useState(null);
  const [editingSubLabel,setESL] = useState("");
  const [showArchived,setShowArchived] = useState(false);
  const [editingIR,setEIR]     = useState(null);
  const [editingIRLabel,setEIRL] = useState("");
  const [editingColor,setEC]   = useState(null); // id of env being color-edited
  const [showReset,setShowReset] = useState(false);
  const [importMsg,setImportMsg] = useState("");
  const [showBackup,setShowBackup] = useState(false);
  const [catTab,setCatTab]     = useState("envelopes");

  // History filters
  const [hPeriod,setHPeriod]   = useState("all");
  const [hDateFrom,setHDF]     = useState("");
  const [hDateTo,setHDT]       = useState("");
  const [hType,setHType]       = useState("all");
  const [hEnv,setHEnv]         = useState("all");
  const [hSubcat,setHSC]       = useState("all");
  const [chartPeriod,setCP]    = useState("month");
  const [chartOffset,setCO]    = useState(0);
  function setChartPeriod(p) { setCP(p); setCO(0); }

  // New sinking fund form
  const [sfLabel,setSFL]       = useState("");
  const [sfIcon,setSFI]        = useState("target");
  const [sfGoal,setSFG]        = useState("");
  const [sfMonthly,setSFM]     = useState("");

  // New income rule form
  const [newIRLabel,setNIRL]   = useState("");
  const [newIRIcon,setNIRI]    = useState("cash");
  const [newIRSplit,setNIRS]   = useState(()=>Object.fromEntries(DEFAULT_ENVELOPES.map(e=>[e.id,0])));

  // Recurring expenses
  const [recurExp,setRE]       = useState(()=>pload(pid,"re",[]));
  const [reLabel,setREL]       = useState("");
  const [reAmt,setREA]         = useState("");
  const [rePeriod,setREP]      = useState("monthly");
  const [reScId,setRESC]       = useState("");
  const [reNextDate,setREND]   = useState(new Date().toISOString().slice(0,10));

  // Save profiles list + active
  useEffect(()=>{ save("sf_profiles",profiles); },[profiles]);
  useEffect(()=>{ save("sf_active",activeId); },[activeId]);

  // Save per-profile data
  useEffect(()=>{ psave(pid,"txs",txs); },[txs,pid]);
  useEffect(()=>{ psave(pid,"bal",bal); },[bal,pid]);
  useEffect(()=>{ psave(pid,"env",envelopes); },[envelopes,pid]);
  useEffect(()=>{ psave(pid,"sub",subcats); },[subcats,pid]);
  useEffect(()=>{ psave(pid,"ir",incomeRules); },[incomeRules,pid]);
  useEffect(()=>{ psave(pid,"max",envMax); },[envMax,pid]);
  useEffect(()=>{ psave(pid,"sinks",sinkFunds); },[sinkFunds,pid]);
  useEffect(()=>{ psave(pid,"re",recurExp); },[recurExp,pid]);

  // When profile switches — reload all data for new profile
  function switchProfile(id) {
    setActiveId(id);
    setTab("home");
    setShowP(false);
    setAmount(""); setLabel(""); setNote("");
    reloadProfileState(id);
  }

  // Recharge l'état React depuis localStorage (utilisé aussi par la synchro cloud)
  function reloadProfileState(id) {
    setTxs(pload(id,"txs",[]));
    setBal(pload(id,"bal",{survie:0,tresorerie:0,operationnel:0,differable:0}));
    const _envs = pload(id,"env",DEFAULT_ENVELOPES);
    const _TRES = { id:"tresorerie", label:"Trésorerie", color:"#B4FF00", bg:"#141005", system:true };
    const _hasTres = _envs.some(e=>e.id==="tresorerie");
    const _restored = _hasTres ? _envs : [_TRES,..._envs];
    setEnv(_restored.map(e=>e.id==="tresorerie"?{...e,system:true}:e));
    setSub(pload(id,"sub",DEFAULT_SUBCATS));
    setIR(pload(id,"ir",DEFAULT_INCOME_RULES));
    setEnvMax(pload(id,"max",{}));
    setSF(pload(id,"sinks",[]));
    setRE(pload(id,"re",[]));
    setCurrency(pload(id,"currency","Ar"));
    setLang(pload(id,"lang","fr"));
    setCoussin(pload(id,"coussin",100000));
    setSeuils(pload(id, SEUILS_KEY, { alerte:60000, blocage:25000 }));
  }

  // Always protect system envelopes
  const TRES_DEFAULT = { id:"tresorerie", label:"Trésorerie", color:"#B4FF00", bg:"#141005", system:true };
  function safeSetEnv(updater) {
    setEnv(prev => {
      const next = typeof updater === "function" ? updater(prev) : updater;
      // Re-inject tresorerie if missing, always enforce system flag
      const hasTres = next.some(e=>e.id==="tresorerie");
      const restored = hasTres ? next : [TRES_DEFAULT,...next];
      return restored.map(e=>e.id==="tresorerie"?{...e,system:true}:e);
    });
  }

  function resetProfile() {
    addTombstones(pid, txs.map(t=>t.id));
    const TRES = { id:"tresorerie", label:"Trésorerie", color:"#B4FF00", bg:"#141005", system:true };
    setBal({survie:0,tresorerie:0,operationnel:0,differable:0});
    safeSetEnv(DEFAULT_ENVELOPES);
    setSub(DEFAULT_SUBCATS);
    setIR(DEFAULT_INCOME_RULES);
    setEnvMax({});
    setSF([]);
    setRE([]);
    setTxs([]);
    setShowReset(false);
  }

  // ── EXPORT / IMPORT — per profile backup (works for ANY profile, not just active) ──
  function exportProfileById(profileId, profileName) {
    const data = {
      app: "kajy",
      version: 1,
      exportedAt: new Date().toISOString(),
      profile: { id: profileId, name: profileName },
      data: {
        txs:    pload(profileId,"txs",[]),
        bal:    pload(profileId,"bal",{survie:0,tresorerie:0,operationnel:0,differable:0}),
        env:    pload(profileId,"env",DEFAULT_ENVELOPES),
        sub:    pload(profileId,"sub",DEFAULT_SUBCATS),
        ir:     pload(profileId,"ir",DEFAULT_INCOME_RULES),
        max:    pload(profileId,"max",{}),
        sinks:  pload(profileId,"sinks",[]),
        re:     pload(profileId,"re",[]),
      },
    };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const safeName = profileName.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    a.href = url;
    const now = new Date();
    const ts = now.toISOString().slice(0,19).replace("T","-").replace(/:/g,"h").replace("hm","h").slice(0,18);
    a.download = `kajy-${safeName}-${ts}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  function importProfileById(profileId, file) {
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const parsed = JSON.parse(e.target.result);
        if (!parsed.data) { setImportMsg("Fichier invalide."); return; }
        const d = parsed.data;
        const TRES = { id:"tresorerie", label:"Trésorerie", color:"#B4FF00", bg:"#141005", system:true };
        let envs = d.env || DEFAULT_ENVELOPES;
        if (!envs.some(x=>x.id==="tresorerie")) envs = [TRES, ...envs];
        envs = envs.map(x=>x.id==="tresorerie"?{...x,system:true}:x);

        // Les transactions absentes du fichier importé sont considérées supprimées (synchro cloud)
        { const keep = new Set((d.txs||[]).map(t=>t.id)); addTombstones(profileId, pload(profileId,"txs",[]).map(t=>t.id).filter(i=>!keep.has(i))); }
        // Save directly to that profile's storage
        psave(profileId,"txs", d.txs || []);
        psave(profileId,"bal", d.bal || {survie:0,tresorerie:0,operationnel:0,differable:0});
        psave(profileId,"env", envs);
        psave(profileId,"sub", d.sub || DEFAULT_SUBCATS);
        psave(profileId,"ir",  d.ir || DEFAULT_INCOME_RULES);
        psave(profileId,"max", d.max || {});
        psave(profileId,"sinks", d.sinks || []);
        psave(profileId,"re",  d.re || []);

        // If importing into the currently active profile, refresh in-memory state too
        if (profileId === activeId) {
          setTxs(d.txs || []);
          setBal(d.bal || {survie:0,tresorerie:0,operationnel:0,differable:0});
          setEnv(envs);
          setSub(d.sub || DEFAULT_SUBCATS);
          setIR(d.ir || DEFAULT_INCOME_RULES);
          setEnvMax(d.max || {});
          setSF(d.sinks || []);
          setRE(d.re || []);
        }
        setImportMsg("✓ Importé avec succès.");
        setTimeout(()=>setImportMsg(""), 3000);
      } catch (err) {
        setImportMsg("Erreur de lecture du fichier.");
      }
    };
    reader.readAsText(file);
  }

  function createProfile() {
    if(!newPName.trim()) return;
    const np = makeDefaultProfile(newPName.trim());
    setProfiles(p=>[...p,np]);
    setNPN("");
    setShowP(false);
    // Launch onboarding for new profile
    setOnboarding({ profileId: np.id, prefillName: newPName.trim() });
  }

  function completeOnboarding({ name, currency: cur, lang: lg, envelopes: envs, incomeRules: ir, subcats: sc, imported }) {
    const pid2 = onboarding.profileId;
    // Rename profile if name changed
    setProfiles(ps=>ps.map(p=>p.id===pid2?{...p,name:name||p.name}:p));
    // Save all profile data
    psave(pid2,"currency", cur);
    psave(pid2,"lang", lg||"fr");
    psave(pid2,"env", envs);
    psave(pid2,"sub", sc);
    psave(pid2,"ir", ir);
    const initBal = imported?.bal || Object.fromEntries(envs.map(e=>[e.id,0]));
    psave(pid2,"bal", initBal);
    psave(pid2,"txs", imported?.txs || []);
    psave(pid2,"max", imported?.max || {});
    psave(pid2,"sinks", imported?.sinks || []);
    psave(pid2,"re",  imported?.re || []);
    // Mark this profile as configured so onboarding doesn't re-trigger
    save(`sf_ob_${pid2}`, true);
    setOnboarding(null);
    switchProfile(pid2);
  }

  function deleteProfile(id) {
    if(profiles.length<=1) return;
    queueProfileDelete(id);
    const remaining = profiles.filter(p=>p.id!==id);
    setProfiles(remaining);
    if(activeId===id) switchProfile(remaining[0].id);
  }

  function renameProfile(id, newName) {
    if(!newName.trim()) return;
    setProfiles(ps => ps.map(p => p.id===id ? {...p, name:newName.trim()} : p));
  }

  // Calculate disponible from all non-system envelopes, defaulting missing keys to 0
  const disponible = envelopes
    .filter(e=>!e.system)
    .reduce((a,e)=>a+(bal[e.id]||0), 0);
  const amt = parseFloat(amount)||0;

  let sColor=T.isDark?"#34D399":T.greenText,sBg=T.isDark?"#061510":"#EEFFD0",sMsg="Situation stable";
  if(disponible<=SEUILS.blocage){sColor=T.isDark?"#F87171":"#B91C1C";sBg=T.isDark?"#1A0808":"#FBBFBF";sMsg="Blocage — Survie uniquement";}
  else if(disponible<=SEUILS.alerte){sColor=T.isDark?"#FBBF24":"#92400E";sBg=T.isDark?"#141005":"#FDE68A";sMsg="Alerte — Relancer un client";}

  // ── Coussin sécurité Trésorerie ──────────────────────────────────────────────
  const COUSSIN_KEY = "coussin";
  const [coussin, setCoussin] = useState(()=>pload(pid, COUSSIN_KEY, 100000));
  useEffect(()=>{ psave(pid, COUSSIN_KEY, coussin); },[coussin,pid]);

  // ── Urgence Trésorerie ───────────────────────────────────────────────────────
  const [urgencyModal, setUrgencyModal] = useState(null);
  // urgencyModal = null | { step: "confirm"|"phrase"|"pin"|"done", amt, label, pinInput, pinError, phraseInput }

  function submitUrgency(pinCode) {
    if(!urgencyModal) return;
    const amount = parseFloat(urgencyModal.amt)||0;
    if(!amount||!urgencyModal.label.trim()) return;
    const storedPin = load(PIN_KEY, null);
    if(pinCode !== storedPin) {
      setUrgencyModal(u=>({...u, pinError:true, pinInput:""}));
      setTimeout(()=>setUrgencyModal(u=>u?{...u,pinError:false}:null), 600);
      return;
    }
    // Enregistrer la dépense urgence
    // directEnvelopeId garantit que recalcBal débite toujours la Trésorerie,
    // même si aucun subcat n'est lié à cette enveloppe
    const sc = subcats.find(s=>s.envelopeId==="tresorerie");
    const tx = { id:uid(), date:new Date().toISOString(), type:"expense", amount,
      label:`${urgencyModal.label.trim()}`, note:"Urgence Trésorerie",
      subcatId:sc?.id||"", directEnvelopeId:"tresorerie", incomeType:"", recur:"none" };
    setTxs(t=>[tx,...t]);
    setBal(b=>({...b, tresorerie:(b.tresorerie||0)-amount}));
    setUrgencyModal({step:"done", amt:urgencyModal.amt, label:urgencyModal.label});
    setTimeout(()=>setUrgencyModal(null), 1500);
  }

  // ── Overdraft modal ──────────────────────────────────────────────────────────
  const [overdraft, setOverdraft] = useState(null);
  // overdraft = { tx, envelopeId, envelopeLabel, currentBal, amt, shortage }

  function submit() {
    if(!amt) return;
    const tx={ id:uid(), date:new Date(txDate).toISOString(), type:addMode, amount:amt, label, note, incomeType, subcatId, recur, ...(addMode==="income"&&resetBars?{resetBars:true}:{}),
      ...(addMode==="income"&&incomeRules[incomeType]?{split:{...incomeRules[incomeType].split}, incomeSnap:{label:incomeRules[incomeType].label,icon:incomeRules[incomeType].icon,color:incomeRules[incomeType].color,split:{...incomeRules[incomeType].split}}}:{}) };

    if(addMode==="income"){
      const rule=incomeRules[incomeType];
      if(!rule) return;
      const nb={...bal}, nm={...envMax};
      applyIncome(nb, nm, rule.split, amt, envelopes.map(e=>e.id), resetBars);
      setBal(nb); setEnvMax(nm); setTxs([tx,...txs]);
      setResetBars(false);
      setAmount(""); setLabel(""); setNote(""); setShowNote(false); setRecur("none");
      setTxDate(new Date().toISOString().slice(0,10));
      fbFlash(setSubmitFeedback);
      setTimeout(()=>setTab("home"), 1200);
      return;
    }

    // ── EXPENSE — check for overdraft ────────────────────────────────────────
    const sc = subcats.find(s=>s.id===subcatId);
    if(!sc?.envelopeId) return;
    const envId = sc.envelopeId;
    const currentBal = bal[envId]||0;

    if(amt > currentBal) {
      // Trigger overdraft modal
      // shortage = only what the main envelope can't cover (ignore existing negative)
      const availFromMain = Math.max(0, currentBal);
      const shortage = amt - availFromMain;
      const env = envelopes.find(e=>e.id===envId);
      setOverdraft({
        tx, envId, envLabel:env?.label||envId,
        currentBal, amt, shortage,
      });
      return;
    }

    // Normal expense — enough balance
    const nb={...bal};
    nb[envId]=(nb[envId]||0)-amt;
    setBal(nb); setTxs([tx,...txs]);
    setAmount(""); setLabel(""); setNote(""); setShowNote(false); setRecur("none");
    setTxDate(new Date().toISOString().slice(0,10));
    fbFlash(setSubmitFeedback);
    setTimeout(()=>setTab("home"), 1200);
  }

  // Répartit une dépense en solde insuffisant : autre enveloppe → enveloppe d'origine → dette. Jamais de négatif.
  function debtSplit(tx, envId, amt, fbId, lender, b) {
    const sp = splitPayment(amt, b[envId]||0, fbId?(b[fbId]||0):0);
    const nb = {...b};
    nb[envId] = (nb[envId]||0) - sp.baseCovered;
    if(fbId && sp.fallbackCovered) nb[fbId] = (nb[fbId]||0) - sp.fallbackCovered;
    const finalTx = { ...tx, baseCovered:sp.baseCovered,
      ...(fbId&&sp.fallbackCovered?{ fallbackEnvId:fbId, fallbackCovered:sp.fallbackCovered }:{}),
      ...(sp.borrowed>0?{ borrowed:sp.borrowed, lender:lender||"" }:{}) };
    return { nb, finalTx };
  }

  function confirmOverdraft(fallbackEnvId, lender) {
    if(!overdraft) return;
    const { tx, envId, amt } = overdraft;
    const { nb, finalTx } = debtSplit(tx, envId, amt, fallbackEnvId, lender, bal);
    setBal(nb);
    setTxs([finalTx,...txs]);
    setOverdraft(null);
    setAmount(""); setLabel(""); setNote(""); setShowNote(false); setRecur("none");
    setTxDate(new Date().toISOString().slice(0,10));
    fbFlash(setSubmitFeedback);
    setTimeout(()=>setTab("home"), 1200);
  }

  // Références des barres : rejeu de l'historique (même logique que la synchro, voir syncCore.js).
  // Soldes : si une transaction vient d'être supprimée, on annule UNIQUEMENT son effet sur les soldes actuels.
  // Un rejeu complet ferait ressortir d'un coup tous les écarts d'anciennes transactions (chiffres inexpliqués).
  function recalcBal(remainingTxs, removedTxs) {
    const r = recalcPure(remainingTxs, envelopes, subcats, incomeRules);
    setEnvMax(r.max);
    if (removedTxs && removedTxs.length) {
      const ids = new Set(envelopes.map(e=>e.id));
      setBal(b=>removedTxs.reduce((acc,t)=>balAfterDelete(acc, t, ids, subcats, incomeRules), b));
    } else {
      setBal(r.bal);
    }
  }

  function deleteTx(txId) {
    const removed = txs.find(t=>t.id===txId);
    // Supprimer une dette supprime aussi ses remboursements (leur argent revient aux enveloppes)
    const repays = removed&&removed.borrowed>0 ? txs.filter(t=>t.repaysTxId===txId) : [];
    const gone = [removed, ...repays].filter(Boolean);
    addTombstones(pid, gone.map(t=>t.id));
    const goneIds = new Set(gone.map(t=>t.id));
    const remaining = txs.filter(t=>!goneIds.has(t.id));
    setTxs(remaining);
    recalcBal(remaining, gone);
  }

  // Si le type de revenu sélectionné est archivé ou supprimé, on revient sur un type actif
  useEffect(()=>{
    const act=Object.entries(incomeRules).filter(([,r])=>!r.archived).map(([k])=>k);
    if(act.length && !act.includes(incomeType)) setIT(act[0]);
  },[incomeRules]);

  // Supprimer un type de revenu : ses revenus gardent nom, icône, couleur et répartition (copie dans chaque transaction)
  function deleteIncomeRule(k) {
    const r = incomeRules[k]; if(!r) return;
    const snap = { label:r.label, icon:r.icon, color:r.color, split:{...r.split} };
    setTxs(ts=>ts.map(t=>t.type==="income"&&t.incomeType===k
      ? { ...t, incomeSnap:t.incomeSnap||snap, ...(t.split?{}:{split:{...r.split}}) } : t));
    setIR(rules=>{ const n={...rules}; delete n[k]; return n; });
  }

  // ── Dettes (déduites des transactions) ──────────────────────────────────────
  const debts = useMemo(()=>debtsOf(txs), [txs]);
  const realTxs = useMemo(()=>txs.filter(t=>t.type!=="debt"), [txs]);
  const totalDebt = debts.reduce((a,d)=>a+d.left, 0);
  const [repayDebt, setRepayDebt] = useState(null);
  const [showAllDebts, setShowAllDebts] = useState(false);
  const [addDebtOpen, setAddDebtOpen] = useState(false); // false | true (ajout) | dette en cours de correction
  // Dette ancienne : type "debt" → ignorée par les soldes, l'Historique, les graphiques et les dépenses
  function addDebt(amount, lender, label) {
    const tx = { id:uid(), date:new Date().toISOString(), type:"debt", amount, borrowed:amount, lender, label,
      note:"", subcatId:"", incomeType:"", recur:"none" };
    setTxs(t=>[tx,...t]);
    setAddDebtOpen(false);
  }
  function editDebt(amount, lender, label) {
    const id = addDebtOpen&&addDebtOpen.tx&&addDebtOpen.tx.id; if(!id) return;
    setTxs(t=>t.map(x=>x.id===id?{...x, amount, borrowed:amount, lender, label}:x));
    setAddDebtOpen(false);
  }
  function removeDebt(d) {
    if(!window.confirm(`Supprimer cette dette${d.paid>0?" et ses remboursements (l'argent revient aux enveloppes)":""} ?`)) return;
    deleteTx(d.tx.id);
  }
  function repay(amount, envId) {
    const d = repayDebt; if(!d) return;
    const tx = { id:uid(), date:new Date().toISOString(), type:"expense", amount,
      label:`Remboursement — ${d.tx.lender||d.tx.label||"emprunt"}`, note:"Remboursement dette",
      subcatId:"", directEnvelopeId:envId, repaysTxId:d.tx.id, incomeType:"", recur:"none" };
    setBal(b=>({...b, [envId]:(b[envId]||0)-amount}));
    setTxs(t=>[tx,...t]);
    setRepayDebt(null);
  }

  function addSinkingFund() {
    if(!sfLabel.trim()||!parseFloat(sfGoal)) return;
    setSF([...sinkFunds,{ id:uid(), label:sfLabel.trim(), icon:sfIcon, goal:parseFloat(sfGoal), current:0, monthly:parseFloat(sfMonthly)||0 }]);
    setSFL(""); setSFG(""); setSFM(""); setSFI("target");
  }
  function addToSink(sfId, amount) {
    const totalAlloue = sinkFunds.reduce((a,f)=>a+f.current, 0);
    const sfDisponible = Math.max(0, (bal.tresorerie||0) - totalAlloue);
    if(amount > sfDisponible) return;
    // Juste étiqueter — ne pas déduire de bal.tresorerie
    // bal.tresorerie = solde total, l'étiquetage SF est virtuel
    setSF(sinkFunds.map(f=>f.id===sfId?{...f,current:Math.min(f.goal,f.current+amount)}:f));
  }
  function deleteSink(sfId) {
    // Supprimer le SF — pas besoin de rembourser car on n'a jamais déduit de bal.tresorerie
    setSF(sinkFunds.filter(x=>x.id!==sfId));
  }
  function useSinkFund(sfId, amount, label, afterAction) {
    const f = sinkFunds.find(x=>x.id===sfId);
    if(!f||amount>f.current) return;
    // C'est ici qu'on déduit vraiment de la Trésorerie — au moment de l'utilisation réelle
    const sc = subcats.find(s=>s.envelopeId==="tresorerie");
    const tx = { id:uid(), date:new Date().toISOString(), type:"expense", amount, label:`${label} (SF)`, note:`Sinking Fund — ${f.label}`, subcatId:sc?.id||"", directEnvelopeId:"tresorerie", incomeType:"", recur:"none" };
    setTxs(t=>[tx,...t]);
    setBal(b=>({...b, tresorerie:(b.tresorerie||0)-amount}));
    if(afterAction==="close") {
      // Clôturer — supprimer le SF, pas de remboursement (l'étiquetage était virtuel)
      setSF(sinkFunds.filter(x=>x.id!==sfId));
    } else {
      // Remettre à zéro — garder le SF mais vider le current
      setSF(sinkFunds.map(x=>x.id===sfId?{...x,current:0}:x));
    }
  }

  // Recurring expenses functions
  function addRecurExp() {
    const a = parseFloat(reAmt);
    if(!reLabel.trim()||!a||!reScId) return;
    setRE(r=>[...r,{ id:uid(), label:reLabel.trim(), amount:a, period:rePeriod, subcatId:reScId, nextDate:reNextDate, active:true }]);
    setREL(""); setREA(""); setRESC(""); setREND(new Date().toISOString().slice(0,10));
  }
  function deleteRecurExp(id) { setRE(r=>r.filter(x=>x.id!==id)); }
  function toggleRecurExp(id) { setRE(r=>r.map(x=>x.id===id?{...x,active:!x.active}:x)); }
  function payRecurExp(re) {
    const sc = subcats.find(s=>s.id===re.subcatId);
    const envId = sc?.envelopeId;
    const currentBal = bal[envId]||0;

    function doAdvanceDate() {
      const next=new Date(re.nextDate);
      if(re.period==="weekly") next.setDate(next.getDate()+7);
      else if(re.period==="monthly") next.setMonth(next.getMonth()+1);
      else if(re.period==="yearly") next.setFullYear(next.getFullYear()+1);
      setRE(r=>r.map(x=>x.id===re.id?{...x,nextDate:next.toISOString().slice(0,10)}:x));
    }

    function doRecord(fromEnvId, lender) {
      const base={ id:uid(), date:new Date().toISOString(), type:"expense", amount:re.amount, label:re.label, note:"Récurrent", incomeType:"", subcatId:re.subcatId, recur:re.period };
      const { nb, finalTx } = debtSplit(base, envId, re.amount, fromEnvId, lender, bal);
      setBal(nb);
      setTxs(t=>[finalTx,...t]);
      doAdvanceDate();
    }

    if(currentBal >= re.amount) {
      // Sufficient funds
      doRecord(null, 0);
    } else {
      // Insufficient — trigger overdraft modal
      const availFromMain = Math.max(0, currentBal);
      const shortage = re.amount - availFromMain;
      const env = envelopes.find(e=>e.id===envId);
      setOverdraft({
        amt: re.amount,
        envId,
        envLabel: env?.label||"",
        currentBal,
        shortage,
        onConfirm:(fallbackEnvId, lender)=>{
          doRecord(fallbackEnvId, lender);
          setOverdraft(null);
        }
      });
    }
  }

  // Days until next payment
  // History filter
  const filteredTxs = useMemo(()=>{
    const now=new Date();
    return realTxs.filter(tx=>{
      const d=new Date(tx.date);
      if(hType!=="all"&&tx.type!==hType) return false;
      // Specific date range
      if(hDateFrom){ const df=new Date(hDateFrom); df.setHours(0,0,0,0); if(d<df) return false; }
      if(hDateTo){ const dt=new Date(hDateTo); dt.setHours(23,59,59,999); if(d>dt) return false; }
      // Period presets (only if no custom date set)
      if(!hDateFrom&&!hDateTo){
        if(hPeriod==="day"){ if(d.toDateString()!==now.toDateString()) return false; }
        else if(hPeriod==="week"){ const w=new Date(now); w.setDate(w.getDate()-7); if(d<w) return false; }
        else if(hPeriod==="month"){ if(d.getMonth()!==now.getMonth()||d.getFullYear()!==now.getFullYear()) return false; }
        else if(hPeriod==="year"){ if(d.getFullYear()!==now.getFullYear()) return false; }
      }
      if(hEnv!=="all"&&tx.type==="expense"){ const sc=subcats.find(s=>s.id===tx.subcatId); if(sc?.envelopeId!==hEnv) return false; }
      if(hSubcat!=="all"&&tx.type==="expense"&&tx.subcatId!==hSubcat) return false;
      return true;
    });
  },[realTxs,hPeriod,hDateFrom,hDateTo,hType,hEnv,hSubcat,subcats]);

  const grouped=filteredTxs.reduce((acc,tx)=>{ const d=new Date(tx.date).toDateString(); if(!acc[d]) acc[d]=[]; acc[d].push(tx); return acc; },{});

  function pressKey(k) {
    if(k==="⌫"){ setAmount(a=>a.slice(0,-1)||""); return; }
    if(k==="."&&amount.includes(".")) return;
    if(amount.length>=10) return;
    setAmount(a=>a+k);
  }

  const inp={ width:"100%",padding:"10px 14px",borderRadius:12,border:`1px solid ${T.border}`,fontSize:14,color:T.text,background:T.card2,boxSizing:"border-box",outline:"none" };

  function SplitPreview() {
    if(!amt) return null;
    const rule=incomeRules[incomeType];
    if(!rule) return null;
    return (
      <div style={{background:T.card2,borderRadius:12,padding:"12px 14px",border:`1px solid ${T.border}`}}>
        <div style={{fontSize:10,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:10}}>RÉPARTITION AUTOMATIQUE</div>
        {Object.entries(rule.split||{}).map(([key,pct])=>{
          if(!pct) return null;
          const env=envelopes.find(e=>e.id===key); if(!env) return null;
          return (
            <div key={key} style={{marginBottom:8}}>
              <div style={{display:"flex",justifyContent:"space-between",marginBottom:4}}>
                <span style={{fontSize:12,color:"#CBD5E1",fontWeight:600}}>● <span style={{color:envTextColor(env.color)}}>{env.label}</span> {pct}%</span>
                <span style={{fontSize:12,fontWeight:800,color:envTextColor(env.color)}}>{fmt(amt*pct/100)}</span>
              </div>
              <div style={{height:3,background:T.muted,borderRadius:4}}><div style={{height:"100%",width:pct+"%",background:env.color,borderRadius:4}}/></div>
            </div>
          );
        })}
      </div>
    );
  }

  // Subcats filtered by selected envelope for history
  const filteredSubcats = hEnv==="all" ? subcats : subcats.filter(s=>s.envelopeId===hEnv);

  // ── CLOUD SYNC ──────────────────────────────────────────────────────────────
  const [showCloud, setShowCloud] = useState(false);
  const [cloud, setCloud] = useState({ user:null, status:"idle", lastAt:null, msg:"" });
  const syncingRef = useRef(false);
  const rerunRef = useRef(false);
  const activeRef = useRef(pid);            activeRef.current = pid;
  const profilesRef = useRef(profiles);     profilesRef.current = profiles;
  const onboardingRef = useRef(onboarding); onboardingRef.current = onboarding;
  const reloadRef = useRef(null);           reloadRef.current = reloadProfileState;
  const switchRef = useRef(null);           switchRef.current = switchProfile;

  const runRef = useRef(null);
  // Renvoie une promesse terminée à la fin de la synchro (utile pour inviter / rejoindre)
  function syncNow() {
    if (!cloudEnabled) return Promise.resolve();
    if (syncingRef.current) { rerunRef.current = true; return runRef.current || Promise.resolve(); }
    syncingRef.current = true;
    setCloud(c => c.user ? { ...c, status:"syncing", msg:"" } : c);
    runRef.current = (async () => {
    try {
      const res = await syncAll();
      if (res.skipped) return;
      if (res.profiles && JSON.stringify(res.profiles) !== JSON.stringify(profilesRef.current)) setProfiles(res.profiles);
      const cur = activeRef.current;
      if (res.removed.includes(cur) && res.profiles && res.profiles.length) switchRef.current(res.profiles[0].id);
      else if (res.changed.includes(cur) || res.created.includes(cur)) reloadRef.current(cur);
      // Appareil neuf : le profil récupéré du cloud remplace l'écran de configuration
      if (onboardingRef.current && load(`sf_ob_${onboardingRef.current.profileId}`, false)) setOnboarding(null);
      const notes = [];
      if (res.removed.length) notes.push("Un profil a été retiré de cet appareil (supprimé ailleurs, ou plus partagé avec toi).");
      if (res.detached.length) notes.push("L'accès à un profil partagé t'a été retiré. Ta copie reste sur cet appareil mais n'est plus synchronisée.");
      if (res.conflict) notes.push("Une modification est arrivée pendant la synchro — elle sera envoyée à la prochaine.");
      setCloud(c => ({ ...c, status:"ok", lastAt:new Date().toISOString(), msg: notes.join(" ") }));
    } catch (e) {
      const m = String(e?.message || "");
      const offline = !navigator.onLine || /fetch|network|load failed/i.test(m);
      setCloud(c => ({ ...c, status: offline ? "offline" : "error", msg: offline ? "Hors ligne — la synchro reprendra au retour du réseau." : (m || "Erreur de synchronisation") }));
    } finally {
      syncingRef.current = false;
      if (rerunRef.current) { rerunRef.current = false; setTimeout(syncNow, 300); }
    }
    })();
    return runRef.current;
  }

  // Après avoir rejoint un profil avec un code : on l'ouvre, et on abandonne l'écran de configuration vide
  function afterJoin(localId) {
    const ob = onboardingRef.current;
    if (ob && ob.profileId !== localId) {
      if (!load(`sf_ob_${ob.profileId}`, false) && load("sf_profiles", []).length > 1) {
        Object.keys(localStorage).filter(k=>k.startsWith(`p_${ob.profileId}_`)).forEach(k=>localStorage.removeItem(k));
        setProfiles(ps=>ps.filter(p=>p.id!==ob.profileId));
      }
      setOnboarding(null);
    }
    setShowCloud(false);
    switchProfile(localId);
  }

  // Session au démarrage + retour réseau + retour sur l'app
  useEffect(() => {
    if (!cloudEnabled) return;
    supabase.auth.getSession().then(({ data }) => {
      const u = data.session?.user || null;
      setCloud(c => ({ ...c, user: u ? { id:u.id, email:u.email } : null }));
      if (u) syncNow();
    });
    const { data: sub } = supabase.auth.onAuthStateChange((evt, session) => {
      const u = session?.user || null;
      setCloud(c => ({ ...c, user: u ? { id:u.id, email:u.email } : null, status: u ? c.status : "idle", msg: u ? c.msg : "" }));
      if (evt === "SIGNED_IN" && u) setTimeout(syncNow, 0);
    });
    const onOnline = () => syncNow();
    const onVisible = () => { if (document.visibilityState === "visible") syncNow(); };
    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      sub.subscription.unsubscribe();
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  // Envoi automatique ~2,5 s après la dernière modification
  useEffect(() => {
    if (!cloud.user) return;
    const t = setTimeout(syncNow, 2500);
    return () => clearTimeout(t);
  }, [txs, bal, envelopes, subcats, incomeRules, envMax, sinkFunds, recurExp, currency, lang, seuils, coussin, profiles, cloud.user?.id]);

  // ── LICENSE GATE — check once per device ────────────────────────────────────
  const [licensed, setLicensed] = useState(()=>load(LICENSE_KEY, false));
  if (!licensed) {
    return <LicenseScreen onUnlock={()=>setLicensed(true)}/>;
  }

  // ── LOCK GATE — show PIN screen until unlocked on this device ──────────────
  if (!unlocked) {
    return <LockScreen onUnlock={()=>setUnlocked(true)}/>;
  }

  // ── ONBOARDING GATE ──────────────────────────────────────────────────────────
  if (showCloud) {
    return <CloudScreen cloud={cloud} profiles={profiles} onSync={syncNow} onJoined={afterJoin} onClose={()=>setShowCloud(false)}/>;
  }

  if (onboarding) {
    return <OnboardingScreen onComplete={completeOnboarding} prefillName={onboarding.prefillName||""} onCloud={cloudEnabled?()=>setShowCloud(true):null}/>;
  }

  return (
    <div style={{fontFamily:"'Space Grotesk','Inter',-apple-system,sans-serif",background:T.bg,minHeight:"100vh",color:T.text,display:"flex",transition:"background .2s,color .2s"}}>

      {/* ══ DESKTOP SIDEBAR ═══════════════════════════════════════════════════ */}
      {isDesktop && (
        <div style={{width:220,flexShrink:0,height:"100vh",position:"sticky",top:0,background:T.card,borderRight:`1px solid ${T.border}`,display:"flex",flexDirection:"column",padding:"28px 16px"}}>
          <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:32,padding:"0 8px"}}>
            <div style={{width:34,height:34,borderRadius:10,background:"linear-gradient(135deg,#B4FF00,#5FD34A)",display:"flex",alignItems:"center",justifyContent:"center",fontSize:14,fontWeight:900,color:"#020303",flexShrink:0}}>K</div>
            <div style={{fontSize:15,fontWeight:800,color:T.text}}>Kajy</div>
          </div>

          {NAV_ITEMS.filter(t=>!t.big).map(t=>(
            <button key={t.id} onClick={()=>setTab(t.id)} style={{
              display:"flex",alignItems:"center",gap:12,padding:"11px 12px",borderRadius:12,border:"none",cursor:"pointer",
              background:tab===t.id?T.card2:"transparent",color:tab===t.id?T.accentText:T.sub,marginBottom:4,position:"relative",
              fontSize:14,fontWeight:tab===t.id?700:500,textAlign:"left",
            }}>
              {t.svg(tab===t.id?T.accentText:T.sub)}
              {t.label}
              {t.id==="recurring"&&recurExp.some(r=>r.active&&daysUntil(r.nextDate)<=3)&&(
                <span style={{position:"absolute",top:8,right:10,width:6,height:6,borderRadius:"50%",background:"#F87171"}}/>
              )}
            </button>
          ))}

          <button onClick={()=>setTab("add")} style={{marginTop:16,padding:"12px 0",borderRadius:12,border:"none",cursor:"pointer",background:"linear-gradient(135deg,#B4FF00,#5FD34A)",color:"#020303",fontSize:14,fontWeight:800,display:"flex",alignItems:"center",justifyContent:"center",gap:8}}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke={T.accentBtn} strokeWidth="2.5" strokeLinecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
            Ajouter
          </button>

          <div style={{flex:1}}/>

          <button onClick={()=>setShowP(true)} style={{display:"flex",alignItems:"center",gap:10,padding:"10px 12px",borderRadius:12,border:`1px solid ${T.border}`,background:T.bg,cursor:"pointer",color:T.text}}>
            <div style={{width:26,height:26,borderRadius:8,background:"#B4FF00",display:"flex",alignItems:"center",justifyContent:"center",fontSize:12,fontWeight:800,color:"#020303",flexShrink:0}}>{activeProfile.name[0].toUpperCase()}</div>
            <span style={{fontSize:13,fontWeight:600,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{activeProfile.name}</span>
          </button>
        </div>
      )}

      {/* ══ MAIN CONTENT AREA ═════════════════════════════════════════════════ */}
      <div style={{flex:1,maxWidth:isDesktop?720:430,margin:isDesktop?"0 auto":"0 auto",width:"100%",display:"flex",flexDirection:"column",minHeight:"100vh"}}>

      {/* ══ HOME ══════════════════════════════════════════════════════════════ */}
      {/* ══ PROFILE SWITCHER OVERLAY ═════════════════════════════════════════ */}
      {showProfiles&&(
        <div style={{position:"fixed",inset:0,background:T.isDark?"rgba(2,3,3,0.97)":"rgba(245,247,242,0.98)",zIndex:200,display:"flex",flexDirection:"column",maxWidth:430,margin:"0 auto"}}>
          <div style={{padding:"52px 20px 20px",borderBottom:`1px solid ${T.border}`}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:4}}>
              <div style={{fontSize:22,fontWeight:800,color:T.text}}>Profils</div>
              <button onClick={()=>setShowP(false)} style={{background:"none",border:"none",color:T.sub,fontSize:24,cursor:"pointer",padding:0}}>×</button>
            </div>
            <div style={{fontSize:12,color:T.sub}}>Chaque profil a ses propres données</div>
          </div>
          <div style={{flex:1,overflowY:"auto",padding:"16px 20px"}}>
            {profiles.map(p=>(
              <div key={p.id}>
                <div onClick={()=>switchProfile(p.id)} style={{display:"flex",alignItems:"center",gap:10,padding:"14px 16px",background:activeId===p.id?T.card2:T.card,borderRadius:14,marginBottom:4,border:`1.5px solid ${activeId===p.id?T.accent:T.border}`,cursor:"pointer"}}>
                  <div style={{width:40,height:40,borderRadius:12,background:activeId===p.id?T.accent:T.card2,display:"flex",alignItems:"center",justifyContent:"center",fontSize:18,flexShrink:0}}>
                    <span style={{fontSize:16,fontWeight:800,color:activeId===p.id?T.accentBtn:T.accentText}}>{p.name[0].toUpperCase()}</span>
                  </div>
                  <div style={{flex:1,minWidth:0}}>
                    {editingProfile===p.id?(
                      <input value={editingPName} onChange={e=>setEPN(e.target.value)}
                        onClick={e=>e.stopPropagation()}
                        onBlur={()=>{ renameProfile(p.id, editingPName); setEP(null); }}
                        onKeyDown={e=>{ if(e.key==="Enter") e.target.blur(); }}
                        autoFocus
                        style={{width:"100%",padding:"3px 6px",borderRadius:6,border:`1px solid #B4FF0060`,background:T.bg,color:T.text,fontSize:15,fontWeight:700,outline:"none",boxSizing:"border-box"}}/>
                    ):(
                      <div style={{fontSize:15,fontWeight:700,color:activeId===p.id?T.accentText:T.text,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{p.name}</div>
                    )}
                    <div style={{fontSize:11,color:T.sub}}>{activeId===p.id?"Actif":"Appuyer pour switcher"}{isShared(p.id)?" · partagé":""}</div>
                  </div>
                  {activeId===p.id&&<span style={{color:T.accentText,fontSize:18,flexShrink:0}}>✓</span>}

                  {/* Rename icon */}
                  <button onClick={e=>{e.stopPropagation(); setEP(p.id); setEPN(p.name);}} title="Renommer" style={{background:"none",border:"none",color:T.sub,cursor:"pointer",padding:6,flexShrink:0,display:"flex"}}>
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/>
                    </svg>
                  </button>

                  {/* Settings icon */}
                  <button onClick={e=>{e.stopPropagation(); setProfSettings({ profileId:p.id });}} title="Paramètres" style={{background:"none",border:"none",color:T.sub,cursor:"pointer",padding:6,flexShrink:0,display:"flex"}}>
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/>
                    </svg>
                  </button>

                  {/* Export icon */}
                  <button onClick={e=>{e.stopPropagation();exportProfileById(p.id,p.name);}} title="Exporter" style={{background:"none",border:"none",color:T.sub,cursor:"pointer",padding:6,flexShrink:0,display:"flex"}}>
                    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>
                    </svg>
                  </button>

                  {/* Import icon */}
                  <label onClick={e=>e.stopPropagation()} title="Importer" style={{background:"none",border:"none",color:T.sub,cursor:"pointer",padding:6,flexShrink:0,display:"flex"}}>
                    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>
                    </svg>
                    <input type="file" accept="application/json" style={{display:"none"}} onChange={e=>{ if(e.target.files[0]) importProfileById(p.id,e.target.files[0]); e.target.value=""; }}/>
                  </label>

                  {profiles.length>1&&activeId!==p.id&&(
                    <button onClick={e=>{e.stopPropagation();deleteProfile(p.id);}} aria-label="Supprimer" style={{background:"none",border:"none",cursor:"pointer",padding:"2px 4px",display:"flex",flexShrink:0}}><IconTrash size={18} color={T.danger}/></button>
                  )}
                </div>
                {importMsg&&p.id===activeId&&(
                  <div style={{fontSize:11,color:importMsg.startsWith("✓")?T.accentText:T.danger,marginBottom:10,paddingLeft:4,fontWeight:600}}>{importMsg}</div>
                )}
              </div>
            ))}

            <div style={{background:T.card,borderRadius:14,padding:"14px 16px",border:`1px solid ${T.border}`,marginTop:8}}>
              <div style={{fontSize:11,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:10}}>NOUVEAU PROFIL</div>
              <div style={{display:"flex",gap:8}}>
                <input value={newPName} onChange={e=>setNPN(e.target.value)} placeholder="Nom du profil (ex: Famille)"
                  style={{flex:1,padding:"10px 12px",borderRadius:10,border:`1px solid ${T.border}`,background:T.bg,color:T.text,fontSize:14,outline:"none"}}
                  onKeyDown={e=>e.key==="Enter"&&createProfile()}/>
                <button onClick={createProfile} style={{padding:"10px 16px",borderRadius:10,border:"none",background:"#B4FF00",color:"#020303",fontSize:14,fontWeight:800,cursor:"pointer"}}>+</button>
              </div>
            </div>
          </div>

          {/* Bottom-right lock controls */}
          <div style={{position:"absolute",bottom:20,right:20,display:"flex",gap:8}}>
            {cloudEnabled&&(
              <button onClick={()=>setShowCloud(true)} title="Sauvegarde en ligne" style={{width:40,height:40,borderRadius:12,border:`1px solid ${cloud.user?T.accent+"60":T.border}`,background:T.bg,color:cloud.user?T.accentText:T.sub,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center"}}>
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M18 10h-1.26A8 8 0 109 20h9a5 5 0 000-10z"/>
                </svg>
              </button>
            )}
            <button onClick={()=>setShowChangePin(true)} title="Changer le code" style={{width:40,height:40,borderRadius:12,border:`1px solid ${T.accent}60`,background:T.card2+"40",color:T.accentText,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center"}}>
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="16" r="1"/><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0110 0v4"/>
              </svg>
            </button>
            <button onClick={()=>{ save(UNLOCKED_KEY,false); setUnlocked(false); }} title="Verrouiller" style={{width:40,height:40,borderRadius:12,border:`1px solid ${T.border}`,background:T.bg,color:T.sub,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center"}}>
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0110 0v4"/>
              </svg>
            </button>
          </div>

          {/* Change PIN modal */}
          {showChangePin && (
            <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.9)",zIndex:300}}>
              <ChangePinScreen onClose={()=>setShowChangePin(false)}/>
            </div>
          )}

          {/* Profile Settings overlay */}
          {profileSettings&&(
            <ProfileSettingsOverlay
              ps_pid={profileSettings.profileId}
              profiles={profiles}
              pid={pid}
              setProfiles={setProfiles}
              setLang={setLang}
              setCurrency={setCurrency}
              setSeuils={setSeuils}
              setCoussin={setCoussin}
              setBal={setBal}
              setEnvMax={setEnvMax}
              onToggleTheme={toggleTheme}
              onClose={()=>setProfSettings(null)}
            />
          )}
        </div>
      )}

      {tab==="home"&&(
        <div style={{flex:1,overflowY:"auto",paddingBottom:90}}>
          <div style={{background:T.isDark?"linear-gradient(160deg,#060E08,#020303)":"#FFFFFF",padding:"52px 20px 24px",borderBottom:`1px solid ${T.border}`}}>
            {/* Profile switcher button */}
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:14}}>
              <button onClick={()=>setShowP(true)} style={{display:"flex",alignItems:"center",gap:8,background:T.card2,border:`1px solid ${T.border}`,borderRadius:20,padding:"5px 12px 5px 6px",cursor:"pointer"}}>
                <div style={{width:24,height:24,borderRadius:8,background:"#B4FF00",display:"flex",alignItems:"center",justifyContent:"center"}}>
                  <span style={{fontSize:12,fontWeight:800,color:"#020303"}}>{activeProfile?.name[0].toUpperCase()}</span>
                </div>
                <span style={{fontSize:13,fontWeight:700,color:T.text}}>{activeProfile?.name}</span>
                <span style={{fontSize:11,color:T.sub}}>▾</span>
              </button>
              <div onClick={()=>cloudEnabled&&setShowCloud(true)} style={{fontSize:11,color:cloud.user&&cloud.status==="error"?T.danger:T.sub,letterSpacing:1,cursor:cloudEnabled?"pointer":"default"}}>
                {cloudEnabled
                  ? (cloud.user
                      ? (cloud.status==="syncing"?"synchro…":cloud.status==="offline"?"hors ligne":cloud.status==="error"?"erreur":"synchronisé")
                      : "sauvegarde en ligne")
                  : `${profiles.length} profil${profiles.length>1?"s":""}`}
              </div>
            </div>

            <div style={{fontSize:11,color:T.sub,letterSpacing:2,fontWeight:700,marginBottom:6}}>SOLDE DISPONIBLE</div>
            <div style={{fontSize:46,fontWeight:900,letterSpacing:-2,lineHeight:1,marginBottom:6,color:disponible<=SEUILS.blocage?T.danger:disponible<=SEUILS.alerte?T.accentText:T.text}}>{fmt(disponible)}</div>
            <div style={{fontSize:13,color:T.sub}}>Trésorerie : <span style={{color:T.accentText,fontWeight:700}}>{fmt(bal.tresorerie||0)}</span></div>
          </div>
          <div style={{padding:"16px 16px 0"}}>
            {disponible<=SEUILS.alerte&&(
              <div style={{background:sBg,border:`1px solid ${sColor}40`,borderRadius:12,padding:"10px 14px",marginBottom:16}}>
                <div style={{fontSize:13,color:sColor,fontWeight:700}}>{sMsg}</div>
                <div style={{fontSize:12,color:T.isDark?sColor+"AA":sColor}}>Seuil : {fmt(disponible<=SEUILS.blocage?SEUILS.blocage:SEUILS.alerte)}</div>
              </div>
            )}

            {/* Chart */}
            <div style={{background:T.isDark?T.card:"#0A0A0A",borderRadius:16,padding:"16px",marginBottom:20,border:`1px solid ${T.isDark?T.border:"#1A1A1A"}`}}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:12}}>
                <div style={{fontSize:13,fontWeight:700,color:T.isDark?T.text:"#FFFFFF"}}>Évolution du solde</div>
                <div style={{display:"flex",gap:4}}>
                  {[["week","7j"],["month","30j"],["year","1an"]].map(([id,lbl])=>(
                    <button key={id} onClick={()=>setChartPeriod(id)} style={{padding:"4px 8px",borderRadius:8,border:"none",cursor:"pointer",fontSize:11,fontWeight:700,background:chartPeriod===id?T.chipBg:T.isDark?T.muted:"#1E1E1E",color:chartPeriod===id?T.chipText:T.isDark?T.sub:"#888884"}}>{lbl}</button>
                  ))}
                </div>
              </div>
              <LineChart txs={realTxs} filter={chartPeriod} offset={chartOffset} onOffsetChange={setCO}/>
            </div>

            {/* Envelopes with progress bars — trésorerie excluded */}
            <div style={{fontSize:11,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:8}}>ENVELOPPES</div>
            <div style={{background:T.card,borderRadius:16,overflow:"hidden",marginBottom:16,border:`1px solid ${T.border}`}}>
              {envelopes.filter(e=>e.id!=="tresorerie").map((env,i,arr)=>(
                <div key={env.id} style={{borderBottom:i<arr.length-1?`1px solid ${T.border}`:undefined}}>
                  <EnvBar env={env} balance={bal[env.id]||0} maxBalance={envMax[env.id]||bal[env.id]||0}/>
                </div>
              ))}
            </div>

            {/* Trésorerie separate */}
            {(()=>{
              const TRES_BG = T.isDark ? T.card : "#CCFF00";
              const TRES_TEXT = T.isDark ? T.accentText : "#030302";
              const TRES_SUB = T.isDark ? T.sub : "#030302CC";
              const TRES_INNER = T.isDark ? T.bg : "#B8E80060";
              const TRES_BORDER = T.isDark ? T.border : "#A8D400";
              return (
            <div style={{background:TRES_BG,borderRadius:16,padding:"14px 16px",marginBottom:20,border:`1px solid ${TRES_BORDER}`}}>
              {(()=>{
                const totalAlloue=sinkFunds.reduce((a,f)=>a+f.current,0);
                const sfDispo=Math.max(0,(bal.tresorerie||0)-totalAlloue);
                // Urgence disponible = trésorerie totale MINUS montants alloués aux SF
                const urgenceDispo = (bal.tresorerie||0) - totalAlloue;
                const urgenceOk = urgenceDispo >= coussin;
                return (
                  <>
                    <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:10}}>
                      <div>
                        <div style={{fontSize:14,fontWeight:700,color:TRES_TEXT}}><IcText n="cash" size={16}>Trésorerie</IcText></div>
                        <div style={{fontSize:11,color:TRES_SUB,marginTop:2}}>Réserve intouchable</div>
                      </div>
                      <div style={{textAlign:"right",display:"flex",flexDirection:"column",alignItems:"flex-end",gap:6}}>
                        <div style={{fontSize:20,fontWeight:900,color:TRES_TEXT}}>{fmt(bal.tresorerie||0)}</div>
                        {urgenceOk ? (
                          <button onClick={()=>setUrgencyModal({step:"confirm",amt:"",label:"",pinInput:"",pinError:false})}
                            style={{padding:"4px 10px",borderRadius:8,border:`1px solid ${T.isDark?"#2A1010":"#030302"}`,background:T.isDark?"#0D0404":"#030302",color:T.isDark?"#F87171":"#CCFF00",fontSize:10,fontWeight:700,cursor:"pointer",letterSpacing:.5}}>
                            <IcText n="siren" size={14} gap={6}>Urgence</IcText>
                          </button>
                        ) : (
                          <div title={totalAlloue>0?`SF alloués : ${fmt(totalAlloue)} — retirer manuellement d'un SF d'abord`:`Coussin min : ${fmt(coussin)}`}
                            style={{padding:"4px 10px",borderRadius:8,border:`1px solid ${TRES_BORDER}`,background:TRES_INNER,color:TRES_SUB,fontSize:10,fontWeight:700,letterSpacing:.5,cursor:"not-allowed",opacity:.6}}>
                            <IcText n="siren" size={14} gap={6}>Urgence</IcText>
                          </div>
                        )}
                      </div>
                    </div>
                    {sinkFunds.length>0&&(
                      <div style={{background:TRES_INNER,borderRadius:10,padding:"10px 12px",marginBottom:10,display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}>
                        <div>
                          <div style={{fontSize:10,color:TRES_SUB,fontWeight:700,letterSpacing:1,marginBottom:2}}>ALLOUÉ SF</div>
                          <div style={{fontSize:14,fontWeight:800,color:T.danger}}>{fmt(totalAlloue)}</div>
                        </div>
                        <div>
                          <div style={{fontSize:10,color:TRES_SUB,fontWeight:700,letterSpacing:1,marginBottom:2}}>DISPONIBLE SF</div>
                          <div style={{fontSize:14,fontWeight:800,color:sfDispo>0?TRES_TEXT:TRES_SUB}}>{fmt(sfDispo)}</div>
                        </div>
                      </div>
                    )}
                    {!urgenceOk&&totalAlloue>0&&(
                      <div style={{fontSize:10,color:TRES_SUB,lineHeight:1.4,marginTop:4,padding:"6px 8px",background:TRES_INNER,borderRadius:8}}>
                        Pour accéder à l'Urgence, retire d'abord des fonds d'un Sinking Fund.
                      </div>
                    )}
                  </>
                );
              })()}
              {/* Sinking funds */}
              {sinkFunds.length>0&&(
                <div style={{marginTop:10}}>
                  <div style={{fontSize:10,color:TRES_SUB,fontWeight:700,letterSpacing:1.5,marginBottom:8}}>SINKING FUNDS</div>
                  {sinkFunds.map((f,i)=>{
                    const totalAlloue=sinkFunds.reduce((a,x)=>a+x.current,0);
                    return <SinkingCard key={f.id} fund={f} onDelete={deleteSink} onAdd={addToSink} onUse={useSinkFund} tresorerie={bal.tresorerie||0} totalAlloue={totalAlloue}/>;
                  })}
                </div>
              )}
              <button onClick={()=>setTab("sinking")} style={{width:"100%",marginTop:8,padding:"9px 0",borderRadius:10,border:`1px solid ${TRES_BORDER}`,background:"none",color:TRES_TEXT,fontSize:13,fontWeight:700,cursor:"pointer"}}>+ Nouveau Sinking Fund</button>
            </div>
              );
            })()}

            {/* Dettes (hors solde total) */}
            {(
              <div style={{marginBottom:16}}>
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"baseline",marginBottom:8}}>
                  <div style={{fontSize:11,color:T.sub,fontWeight:700,letterSpacing:1.5}}>DETTES{debts.length>0&&<span style={{marginLeft:8,fontSize:13,fontWeight:800,color:T.danger,fontFamily:"monospace",letterSpacing:0}}>{fmt(totalDebt)}</span>}</div>
                  <button onClick={()=>setAddDebtOpen(true)} style={{background:"none",border:"none",color:T.accentText,fontSize:12,fontWeight:700,cursor:"pointer",padding:0}}>+ Ajouter</button>
                </div>
                {debts.length>0&&<div style={{background:T.card,borderRadius:16,overflow:"hidden",border:`1px solid ${T.border}`}}>
                  {(showAllDebts?debts:debts.slice(0,3)).map((d,i,arr)=>{
                    const sc=subcats.find(x=>x.id===d.tx.subcatId);
                    const env=envelopes.find(e=>e.id===sc?.envelopeId);
                    return (
                      <div key={d.tx.id} style={{padding:"12px 16px",borderBottom:i<arr.length-1?`1px solid ${T.border}`:"none"}}>
                        <div style={{display:"flex",alignItems:"baseline",gap:10}}>
                          <div style={{flex:1,minWidth:0,fontSize:14,fontWeight:600,color:T.text,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{d.tx.lender||"Emprunt"}</div>
                          <div style={{fontSize:15,fontWeight:800,color:T.danger,fontFamily:"monospace",flexShrink:0}}>{fmt(d.left)}</div>
                        </div>
                        <div style={{display:"flex",alignItems:"center",gap:10,marginTop:6}}>
                          <div style={{flex:1,minWidth:0}}>
                            <div style={{fontSize:11,color:T.sub,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{d.tx.type==="debt"?(d.tx.label||"Ancienne dette"):`pour ${env?.label||sc?.label||"—"} · ${d.tx.label||"dépense"} · ${fmtD(d.tx.date)}`}</div>
                            {d.paid>0&&<div style={{fontSize:10,color:T.sub,marginTop:2}}>déjà remboursé {fmt(d.paid)}</div>}
                          </div>
                          {d.tx.type==="debt"&&<div style={{display:"flex",gap:6,flexShrink:0}}>
                            <IconBtn kind="edit" label="Corriger" onClick={()=>setAddDebtOpen(d)}/>
                            <IconBtn kind="delete" label="Supprimer" onClick={()=>removeDebt(d)}/>
                          </div>}
                          <button onClick={()=>setRepayDebt(d)} style={{padding:"7px 10px",borderRadius:10,border:`1px solid ${T.border}`,background:"none",color:T.accentText,fontSize:12,fontWeight:700,cursor:"pointer",flexShrink:0}}>Rembourser</button>
                        </div>
                      </div>
                    );
                  })}
                </div>}
                {debts.length>3&&<button onClick={()=>setShowAllDebts(v=>!v)} style={{width:"100%",padding:"10px 0",background:"none",border:"none",color:T.accentText,fontSize:13,fontWeight:700,cursor:"pointer"}}>{showAllDebts?"Réduire":`Voir tout (${debts.length}) →`}</button>}
              </div>
            )}

            {/* Recent */}
            {realTxs.length>0&&(
              <>
                <div style={{fontSize:11,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:8}}>RÉCENT</div>
                <div style={{background:T.card,borderRadius:16,overflow:"hidden",border:`1px solid ${T.border}`,marginBottom:8}}>
                  {realTxs.slice(0,3).map((tx,i)=><TxRow key={tx.id} tx={tx} onDelete={deleteTx} subcats={subcats} envelopes={envelopes} incomeRules={incomeRules} last={i===Math.min(2,realTxs.length-1)}/>)}
                </div>
                {realTxs.length>3&&<button onClick={()=>setTab("history")} style={{width:"100%",padding:"12px 0",background:"none",border:"none",color:T.accentText,fontSize:14,fontWeight:700,cursor:"pointer"}}>Voir tout →</button>}
              </>
            )}
          </div>
        </div>
      )}

      {/* ══ ADD ══════════════════════════════════════════════════════════════ */}
      {tab==="add"&&(
        <div style={{flex:1,overflowY:"auto",overflowX:"hidden",maxWidth:"100%",minWidth:0,paddingBottom:90}}>
          {/* Header — lime in light mode, dark card in dark mode */}
          <div style={{background:T.isDark?T.card:"#C4F013",borderBottom:`1px solid ${T.isDark?T.border:"#B0DC00"}`,padding:"52px 16px 14px"}}>
            {/* Mode switcher */}
            <div style={{display:"flex",background:T.isDark?T.bg:"#B0DC00",borderRadius:12,padding:3,marginBottom:14}}>
              {[["expense","Dépense","#F87171"],["income","Revenu",T.isDark?"#34D399":"#030302"]].map(([m,lbl,c])=>(
                <button key={m} onClick={()=>setAddMode(m)} style={{flex:1,padding:"9px 0",borderRadius:10,border:"none",cursor:"pointer",
                  background:addMode===m?(T.isDark?c+"20":"#C4F013"):"transparent",
                  color:addMode===m?(T.isDark?c:"#030302"):T.isDark?T.sub:"#030302A6",
                  fontSize:14,fontWeight:700,
                  boxShadow:addMode===m?(T.isDark?`inset 0 0 0 1.5px ${c}60`:"0 1px 4px #00000020"):"none"}}>{lbl}</button>
              ))}
            </div>
            {/* Amount */}
            <div style={{textAlign:"center",padding:"6px 0 14px"}}>
              <div style={{fontSize:10,color:T.isDark?T.sub:"#030302A6",letterSpacing:2,fontWeight:700,marginBottom:4}}>MONTANT</div>
              <div style={{fontSize:48,fontWeight:900,color:amount?(T.isDark?T.text:"#030302"):(T.isDark?T.border:"#03030270"),letterSpacing:-2,lineHeight:1}}>
                {amount||"0"} <span style={{fontSize:20,color:T.isDark?T.sub:"#030302A6",fontWeight:600}}>{currency}</span>
              </div>
            </div>
            {/* Numpad */}
            <div style={{display:"grid",gridTemplateColumns:"repeat(3,1fr)",gap:2,marginBottom:12}}>
              {["1","2","3","4","5","6","7","8","9",".",0,"⌫"].map((k,i)=>(
                <button key={i} onClick={()=>pressKey(String(k))} style={{padding:"15px 0",fontSize:k==="⌫"?20:22,fontWeight:600,
                  background:k==="⌫"?(T.isDark?T.card:"#C4F013"):(T.isDark?T.card2:"#D4FF1A"),
                  border:`1px solid ${T.isDark?T.border:"#B0DC0060"}`,borderRadius:10,cursor:"pointer",
                  color:k==="⌫"?T.danger:(T.isDark?T.text:"#030302")}}>{k}</button>
              ))}
            </div>
            {/* Alert banner */}
            {addMode==="expense"&&disponible<=seuils.alerte&&(
              <div style={{
                padding:"10px 14px",borderRadius:12,marginBottom:10,
                background:disponible<=seuils.blocage
                  ?(T.isDark?"#1A0808":"#FBBFBF")
                  :(T.isDark?"#141005":"#FDE68A"),
                border:`1px solid ${disponible<=seuils.blocage
                  ?(T.isDark?"#F87171":"#B91C1C")
                  :(T.isDark?"#FBBF24":"#D97706")}`,
                display:"flex",alignItems:"center",gap:10,
              }}>
                <span style={{fontSize:16,flexShrink:0}}><Dot c={disponible<=seuils.blocage?"#F87171":"#FBBF24"} size={12}/></span>
                <div>
                  <div style={{fontSize:12,fontWeight:700,color:disponible<=seuils.blocage
                    ?(T.isDark?"#F87171":"#B91C1C")
                    :(T.isDark?"#FBBF24":"#92400E")}}>
                    {disponible<=seuils.blocage?"Zone de blocage":"Zone d'alerte"}
                  </div>
                  <div style={{fontSize:11,color:T.sub}}>
                    Solde disponible : {fmt(disponible)} — Seuil : {fmt(disponible<=seuils.blocage?seuils.blocage:seuils.alerte)}
                  </div>
                </div>
              </div>
            )}
            {/* Submit */}
            <button onClick={submit} disabled={!amt||submitFeedback} style={{width:"100%",padding:"14px 0",borderRadius:14,border:"none",cursor:amt?"pointer":"not-allowed",
              background:submitFeedback?"#34D399":!amt?(T.isDark?T.muted:"#B0DC0080"):addMode==="income"?(T.isDark?"linear-gradient(135deg,#5FD34A,#B4FF00)":"#030302"):"linear-gradient(90deg,#DC2626,#F87171)",
              color:submitFeedback?"#020303":amt?(T.isDark?T.accentBtn:addMode==="income"?"#C4F013":"#fff"):(T.isDark?T.sub:"#03030270"),
              fontSize:16,fontWeight:800,transition:"all .2s"}}>
              {submitFeedback
                ?(addMode==="income"?"Revenu enregistré !":"Dépense enregistrée !")
                :(addMode==="income"?"Enregistrer le revenu":"Enregistrer la dépense")}
            </button>
          </div>
          <div style={{padding:"16px 16px 0"}}>
            <div style={{marginBottom:14}}>
              <div style={{fontSize:10,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:6}}>DATE</div>
              <input type="date" value={txDate} onChange={e=>setTxDate(e.target.value)} style={{...inp,colorScheme:"dark",maxWidth:"100%"}}/>
            </div>
            {addMode==="income"?(
              <>
                <div style={{fontSize:10,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:8}}>TYPE DE REVENU</div>
                <div style={{display:"flex",gap:6,flexWrap:"wrap",marginBottom:14}}>
                  {Object.entries(incomeRules).filter(([,r])=>!r.archived).map(([k,r])=>(
                    <button key={k} onClick={()=>setIT(k)} style={{flex:"1 1 auto",minWidth:0,padding:"9px 10px",borderRadius:11,border:`1.5px solid ${incomeType===k?r.color:T.border}`,background:incomeType===k?r.color+"18":T.card,color:incomeType===k?envTextColor(r.color):T.sub,fontSize:11,fontWeight:700,cursor:"pointer"}}><span style={{display:"inline-flex",alignItems:"center",gap:5}}><Glyph v={r.icon} size={14}/>{r.label}</span></button>
                  ))}
                </div>
                <div style={{fontSize:10,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:8}}>RENOUVELLEMENT</div>
                <div style={{display:"flex",gap:6,flexWrap:"wrap",marginBottom:14}}>
                  {RECUR_OPTIONS.map(ro=>(
                    <button key={ro.id} onClick={()=>setRecur(ro.id)} style={{padding:"6px 12px",borderRadius:20,border:`1px solid ${recur===ro.id?T.chipBg:T.border}`,background:recur===ro.id?T.chipBg:T.card,color:recur===ro.id?T.chipText:T.sub,fontSize:12,fontWeight:600,cursor:"pointer"}}>{ro.label}</button>
                  ))}
                </div>
                <div style={{marginBottom:14}}><SplitPreview/></div>
                <button onClick={()=>setResetBars(v=>!v)}
                  style={{width:"100%",display:"flex",alignItems:"center",gap:12,padding:"12px 14px",marginBottom:14,borderRadius:12,textAlign:"left",cursor:"pointer",
                    border:`1.5px solid ${resetBars?T.accent:T.border}`,background:resetBars?T.accent+"18":T.card}}>
                  <span style={{width:22,height:22,borderRadius:7,flexShrink:0,display:"flex",alignItems:"center",justifyContent:"center",
                    border:`2px solid ${resetBars?T.accent:T.sub}`,background:resetBars?T.accent:"transparent",color:T.accentBtn,fontSize:14,fontWeight:900}}>{resetBars?"✓":""}</span>
                  <span style={{flex:1}}>
                    <span style={{display:"block",fontSize:13,fontWeight:700,color:T.text}}>Remettre à 100 % les barres concernées</span>
                    <span style={{display:"block",fontSize:11,color:T.sub,marginTop:2,lineHeight:1.4}}>Nouveau point de départ : les enveloppes qui reçoivent ce revenu repartent de leur solde actuel.</span>
                  </span>
                </button>
              </>
            ):(
              <>
                <div style={{fontSize:10,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:8}}>CATÉGORIE</div>
                <div style={{display:"flex",gap:6,flexWrap:"wrap",marginBottom:14}}>
                  {subcats.map(sc=>{ const env=envelopes.find(e=>e.id===sc.envelopeId); const active=subcatId===sc.id; return (
                    <button key={sc.id} onClick={()=>setScId(sc.id)} style={{padding:"7px 13px",borderRadius:20,border:`1.5px solid ${active?env?.color||T.border:T.border}`,background:active?(env?.color||T.accent)+"22":T.card,color:active?envTextColor(env?.color||T.accent):T.sub,fontSize:12,fontWeight:700,cursor:"pointer",display:"flex",alignItems:"center",gap:5}}>
                      <span style={{width:7,height:7,borderRadius:"50%",background:env?.color||T.sub,display:"inline-block",flexShrink:0}}/>{sc.label}
                    </button>
                  );})}
                </div>
              </>
            )}
            <input value={label} onChange={e=>setLabel(e.target.value)} placeholder="Description (optionnel)" style={{...inp,marginBottom:8}}/>
            {!showNote
              ?<button onClick={()=>setShowNote(true)} style={{fontSize:13,color:T.accentText,background:"none",border:"none",cursor:"pointer",padding:0,fontWeight:700,marginBottom:16}}>+ Ajouter une note</button>
              :<input value={note} onChange={e=>setNote(e.target.value)} placeholder="Note..." style={{...inp,marginBottom:16}}/>
            }
          </div>
        </div>
      )}

      {/* ══ HISTORY ══════════════════════════════════════════════════════════ */}
      {tab==="history"&&(
        <div style={{flex:1,overflowY:"auto",paddingBottom:90}}>
          <div style={{padding:"52px 16px 0"}}>
            <div style={{fontSize:28,fontWeight:800,color:T.text,marginBottom:14}}>Historique</div>

            {/* PÉRIODE PRESET */}
            <div style={{fontSize:10,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:6}}>PÉRIODE</div>
            <div style={{display:"flex",gap:5,flexWrap:"wrap",marginBottom:10}}>
              {[["all","Tout"],["day","Jour"],["week","Semaine"],["month","Mois"],["year","Année"]].map(([id,lbl])=>(
                <button key={id} onClick={()=>{ setHPeriod(id); setHDF(""); setHDT(""); }} style={{padding:"5px 11px",borderRadius:20,border:`1px solid ${hPeriod===id&&!hDateFrom&&!hDateTo?T.chipBg:T.border}`,background:hPeriod===id&&!hDateFrom&&!hDateTo?T.chipBg:T.card2,color:hPeriod===id&&!hDateFrom&&!hDateTo?T.chipText:T.sub,fontSize:12,fontWeight:600,cursor:"pointer"}}>{lbl}</button>
              ))}
            </div>

            {/* DATE PRÉCISE */}
            <div style={{fontSize:10,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:6}}>DATE PRÉCISE</div>
            <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8,marginBottom:10}}>
              <div>
                <div style={{fontSize:10,color:T.sub,marginBottom:4}}>Du</div>
                <input type="date" value={hDateFrom} onChange={e=>{ setHDF(e.target.value); setHPeriod("all"); }} style={{...inp,padding:"8px 10px",fontSize:12,colorScheme:"dark"}}/>
              </div>
              <div>
                <div style={{fontSize:10,color:T.sub,marginBottom:4}}>Au</div>
                <input type="date" value={hDateTo} onChange={e=>{ setHDT(e.target.value); setHPeriod("all"); }} style={{...inp,padding:"8px 10px",fontSize:12,colorScheme:"dark"}}/>
              </div>
            </div>
            {(hDateFrom||hDateTo)&&(
              <button onClick={()=>{ setHDF(""); setHDT(""); }} style={{fontSize:12,color:T.danger,background:"none",border:"none",cursor:"pointer",padding:0,fontWeight:600,marginBottom:10}}>× Effacer les dates</button>
            )}

            {/* TYPE */}
            <div style={{fontSize:10,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:6}}>TYPE</div>
            <div style={{display:"flex",gap:5,marginBottom:10}}>
              {[["all","Tous"],["income","Revenus"],["expense","Dépenses"]].map(([id,lbl])=>(
                <button key={id} onClick={()=>setHType(id)} style={{padding:"5px 11px",borderRadius:20,border:`1px solid ${hType===id?T.chipBg:T.border}`,background:hType===id?T.chipBg:T.card2,color:hType===id?T.chipText:T.sub,fontSize:12,fontWeight:600,cursor:"pointer"}}>{lbl}</button>
              ))}
            </div>

            {/* ENVELOPPE */}
            <div style={{fontSize:10,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:6}}>ENVELOPPE</div>
            <div style={{display:"flex",gap:5,flexWrap:"wrap",marginBottom:10}}>
              <button onClick={()=>{ setHEnv("all"); setHSC("all"); }} style={{padding:"5px 11px",borderRadius:20,border:`1px solid ${hEnv==="all"?T.chipBg:T.border}`,background:hEnv==="all"?T.chipBg:T.card2,color:hEnv==="all"?T.chipText:T.sub,fontSize:12,fontWeight:600,cursor:"pointer"}}>Toutes</button>
              {envelopes.map(env=>(
                <button key={env.id} onClick={()=>{ setHEnv(env.id); setHSC("all"); }} style={{padding:"5px 11px",borderRadius:20,border:`1px solid ${hEnv===env.id?env.color:T.border}`,background:hEnv===env.id?env.color+"22":T.card,color:hEnv===env.id?envTextColor(env.color):T.sub,fontSize:12,fontWeight:600,cursor:"pointer"}}>
                  <span style={{display:"inline-block",width:6,height:6,borderRadius:"50%",background:env.color,marginRight:5,verticalAlign:"middle"}}/>{env.label}
                </button>
              ))}
            </div>

            {/* SOUS-CATÉGORIE */}
            {hType!=="income"&&(
              <>
                <div style={{fontSize:10,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:6}}>SOUS-CATÉGORIE</div>
                <div style={{display:"flex",gap:5,flexWrap:"wrap",marginBottom:16}}>
                  <button onClick={()=>setHSC("all")} style={{padding:"5px 11px",borderRadius:20,border:`1px solid ${hSubcat==="all"?T.chipBg:T.border}`,background:hSubcat==="all"?T.chipBg:T.card2,color:hSubcat==="all"?T.chipText:T.sub,fontSize:12,fontWeight:600,cursor:"pointer"}}>Toutes</button>
                  {filteredSubcats.map(sc=>{ const env=envelopes.find(e=>e.id===sc.envelopeId); return (
                    <button key={sc.id} onClick={()=>setHSC(sc.id)} style={{padding:"5px 11px",borderRadius:20,border:`1px solid ${hSubcat===sc.id?env?.color||"#B4FF00":T.border}`,background:hSubcat===sc.id?(env?.color||T.accent)+"22":T.card,color:hSubcat===sc.id?env?.color||"#B4FF00":T.sub,fontSize:12,fontWeight:600,cursor:"pointer",display:"flex",alignItems:"center",gap:4}}>
                      <span style={{width:5,height:5,borderRadius:"50%",background:env?.color||T.sub,display:"inline-block"}}/>{sc.label}
                    </button>
                  );})}
                </div>
              </>
            )}

            {filteredTxs.length===0&&<div style={{background:T.card,borderRadius:16,padding:32,textAlign:"center",color:T.sub,fontSize:15,border:`1px solid ${T.border}`}}>Aucune transaction</div>}
            {Object.entries(grouped).map(([date,list])=>(
              <div key={date} style={{marginBottom:18}}>
                <div style={{fontSize:11,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:6,paddingLeft:4}}>{fmtD(list[0].date).toUpperCase()}</div>
                <div style={{background:T.card,borderRadius:16,overflow:"hidden",border:`1px solid ${T.border}`}}>
                  {list.map((tx,i)=><TxRow key={tx.id} tx={tx} onDelete={deleteTx} subcats={subcats} envelopes={envelopes} incomeRules={incomeRules} last={i===list.length-1}/>)}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ══ SINKING FUND PAGE ═════════════════════════════════════════════════ */}
      {tab==="sinking"&&(
        <div style={{flex:1,overflowY:"auto",paddingBottom:90}}>
          <div style={{padding:"52px 16px 0"}}>
            <div style={{display:"flex",alignItems:"center",gap:12,marginBottom:20}}>
              <button onClick={()=>setTab("home")} style={{background:"none",border:"none",color:T.sub,fontSize:20,cursor:"pointer",padding:0}}>←</button>
              <div style={{fontSize:24,fontWeight:800,color:T.text}}>Sinking Funds</div>
            </div>

            {sinkFunds.map((f,i)=>{
                    const totalAlloue=sinkFunds.reduce((a,x)=>a+x.current,0);
                    return <SinkingCard key={f.id} fund={f} onDelete={deleteSink} onAdd={addToSink} onUse={useSinkFund} tresorerie={bal.tresorerie||0} totalAlloue={totalAlloue}/>;
                  })}

            <div style={{background:T.card,borderRadius:16,padding:"16px",border:`1px solid ${T.border}`,marginTop:16}}>
              <div style={{fontSize:11,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:12}}>NOUVEAU SINKING FUND</div>
              <input value={sfLabel} onChange={e=>setSFL(e.target.value)} placeholder="Nom (ex: Laptop)" style={{...inp,marginBottom:10}}/>
              <div style={{marginBottom:10}}><IconPicker value={sfIcon} onChange={setSFI}/></div>
              <div style={{marginBottom:10}}>
                <div style={{fontSize:10,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:6}}>OBJECTIF (Ar)</div>
                <input type="number" value={sfGoal} onChange={e=>setSFG(e.target.value)} placeholder="500 000" style={inp}/>
              </div>
              <div style={{marginBottom:14}}>
                <div style={{fontSize:10,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:6}}>VERSEMENT MENSUEL (Ar)</div>
                <input type="number" value={sfMonthly} onChange={e=>setSFM(e.target.value)} placeholder="50 000" style={inp}/>
              </div>
              {sfGoal&&sfMonthly&&parseFloat(sfMonthly)>0&&(
                <div style={{background:T.muted,borderRadius:10,padding:"8px 12px",marginBottom:12,fontSize:12,color:T.accentText}}>
                  Atteint en ~{Math.ceil(parseFloat(sfGoal)/parseFloat(sfMonthly))} mois
                </div>
              )}
              <button onClick={addSinkingFund} style={{width:"100%",padding:"12px 0",borderRadius:12,border:"none",background:"#B4FF00",color:"#050607",fontSize:14,fontWeight:800,cursor:"pointer"}}>+ Créer le Sinking Fund</button>
            </div>
          </div>
        </div>
      )}

      {/* ══ CATEGORIES ════════════════════════════════════════════════════════ */}
      {tab==="categories"&&(
        <div style={{flex:1,overflowY:"auto",paddingBottom:90}}>
          <div style={{padding:"52px 16px 0"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:16}}>
              <div style={{fontSize:28,fontWeight:800,color:T.text}}>Catégories</div>
              <button onClick={()=>setShowReset(true)} style={{padding:"6px 12px",borderRadius:10,border:`1px solid #F8717160`,background:T.isDark?"#1A080820":"#FEE2E220",color:T.danger,fontSize:12,fontWeight:700,cursor:"pointer"}}>
                Réinitialiser
              </button>
            </div>

            {/* Reset confirmation modal */}
            {showReset&&(
              <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.85)",zIndex:200,display:"flex",alignItems:"center",justifyContent:"center",padding:24}}>
                <div style={{background:T.card2,borderRadius:20,padding:24,border:`1px solid #F8717160`,maxWidth:320,width:"100%"}}>
                  <div style={{fontSize:18,fontWeight:800,color:T.text,marginBottom:8}}>Réinitialiser le profil ?</div>
                  <div style={{fontSize:13,color:T.sub,marginBottom:20,lineHeight:1.5}}>
                    Toutes les transactions, enveloppes, sinking funds et dépenses récurrentes seront supprimées. Cette action est irréversible.
                  </div>
                  <div style={{display:"flex",gap:10}}>
                    <button onClick={()=>setShowReset(false)} style={{flex:1,padding:"11px 0",borderRadius:12,border:`1px solid ${T.border}`,background:"none",color:T.text,fontSize:14,fontWeight:700,cursor:"pointer"}}>Annuler</button>
                    <button onClick={resetProfile} style={{flex:1,padding:"11px 0",borderRadius:12,border:"none",background:T.isDark?"#F87171":"#B91C1C",color:T.isDark?"#020303":"#fff",fontSize:14,fontWeight:800,cursor:"pointer"}}>Réinitialiser</button>
                  </div>
                </div>
              </div>
            )}
            <div style={{display:"flex",background:T.bg,borderRadius:12,padding:3,marginBottom:20}}>
              {[["envelopes","Enveloppes"],["splits","Répartition %"]].map(([id,lbl])=>(
                <button key={id} onClick={()=>setCatTab(id)} style={{flex:1,padding:"9px 0",borderRadius:10,border:"none",cursor:"pointer",background:catTab===id?T.accent:"transparent",color:catTab===id?T.accentBtn:T.sub,fontSize:13,fontWeight:700}}>{lbl}</button>
              ))}
            </div>

            {catTab==="envelopes"&&(
              <>
                <div style={{fontSize:11,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:10}}>ENVELOPPES</div>
                <div style={{background:T.card,borderRadius:16,overflow:"hidden",border:`1px solid ${T.border}`,marginBottom:16}}>
                  {envelopes.map((env,i)=>(
                    <EnvRow key={env.id} env={env} isLast={i===envelopes.length-1} editingColor={editingColor} editingEnv={editingEnv} editingLabel={editingLabel}
                      setEC={setEC} setEEv={setEEv} setEL={setEL} inp={inp} safeSetEnv={safeSetEnv} envelopes={envelopes} subcats={subcats} setSub={setSub} setIR={setIR} setBal={setBal} setEnvMax={setEnvMax} T={T}/>
                  ))}
                </div>
                <div style={{background:T.card,borderRadius:16,padding:"14px 16px",border:`1px solid ${T.border}`,marginBottom:24}}>
                  <div style={{fontSize:11,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:10}}>NOUVELLE ENVELOPPE</div>
                  <input value={newEnvLabel} onChange={e=>setNEL(e.target.value)} placeholder="Nom" style={{...inp,marginBottom:10}}/>
                  <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:10}}>
                    <span style={{fontSize:12,color:T.sub}}>Couleur :</span>
                    <input type="color" value={newEnvColor} onChange={e=>setNEC(e.target.value)} style={{width:36,height:36,borderRadius:8,border:"none",background:"none",cursor:"pointer"}}/>
                    <span style={{width:20,height:20,borderRadius:"50%",background:newEnvColor,display:"inline-block"}}/>
                  </div>
                  <button onClick={()=>{ if(!newEnvLabel.trim()) return; const id=uid(); safeSetEnv([...envelopes,{id,label:newEnvLabel.trim(),color:newEnvColor,bg:newEnvColor+"22"}]); setBal(b=>({...b,[id]:0})); setNEL(""); setNEC("#B4FF00"); fbFlash(setAEF); }} style={{width:"100%",padding:"10px 0",borderRadius:12,border:"none",background:addEnvFeedback?"#34D399":T.accent,color:addEnvFeedback?"#020303":T.accentBtn,fontSize:14,fontWeight:700,cursor:"pointer",transition:"all .2s"}}>
                    {addEnvFeedback?"Ajouté !":"+ Ajouter"}
                  </button>
                </div>
                {envelopes.map(env=>{
                  const scs=subcats.filter(s=>s.envelopeId===env.id);
                  return (
                    <div key={env.id} style={{marginBottom:20}}>
                      <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:8}}>
                        <span style={{width:10,height:10,borderRadius:"50%",background:env.color,display:"inline-block"}}/>
                        <span style={{fontSize:11,color:envTextColor(env.color),fontWeight:700,letterSpacing:1.5}}>{env.label.toUpperCase()}</span>
                      </div>
                      <div style={{background:T.card,borderRadius:16,overflow:"hidden",border:`1px solid ${T.border}`,marginBottom:10}}>
                        {scs.length===0&&<div style={{padding:"12px 16px",fontSize:13,color:T.sub}}>{env.system?"Passe par Urgence ou Sinking Fund":"Aucune sous-catégorie"}</div>}
                        {scs.map((sc,i)=>(
                          <SubcatRow key={sc.id} sc={sc} env={env} subcats={subcats} setSub={setSub}
                            editingSubcat={editingSubcat} setESC={setESC} editingSubLabel={editingSubLabel} setESL={setESL}
                            isLast={i===scs.length-1}/>
                        ))}
                      </div>
                      {!env.system&&(
                      <div style={{display:"flex",gap:8}}>
                        <input value={newScEnv===env.id?newScLabel:""} onChange={e=>{setNSL(e.target.value);setNSE(env.id);}} placeholder={`+ Sous-catégorie ${env.label}`} style={{...inp,flex:1,fontSize:13}} onFocus={()=>setNSE(env.id)}/>
                        <button onClick={()=>{ if(!newScLabel.trim()||newScEnv!==env.id) return; setSub([...subcats,{id:uid(),label:newScLabel.trim(),envelopeId:env.id}]); setNSL(""); setNSE(""); fbFlash(setASCF); }} style={{padding:"10px 14px",borderRadius:12,border:"none",background:addScFeedback?"#34D399":env.color,color:"#141411",fontSize:14,fontWeight:700,cursor:"pointer",flexShrink:0,transition:"all .2s"}}>
                          {addScFeedback?"✓":"+"}
                        </button>
                      </div>
                      )}
                    </div>
                  );
                })}
              </>
            )}
            {catTab==="splits"&&(
              <>
                {/* ── Existing income types ── */}
                <div style={{fontSize:11,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:6}}>TYPES DE REVENUS</div>
                <div style={{fontSize:12,color:T.sub,marginBottom:12}}>Touche le nom ou l'icône pour les changer. Glisse une ligne : archiver (terminé) ou supprimer. Total répartition = 100%.</div>
                {Object.entries(incomeRules).filter(([,r])=>!r.archived).map(([k,r])=>(
                  <IRRow key={k} k={k} r={r} incomeRules={incomeRules} setIR={setIR} onDeleteRule={deleteIncomeRule}
                    editingIR={editingIR} setEIR={setEIR} editingIRLabel={editingIRLabel} setEIRL={setEIRL}
                    envelopes={envelopes}/>
                ))}
                {Object.values(incomeRules).some(r=>r.archived)&&(
                  <>
                    <button onClick={()=>setShowArchived(v=>!v)} style={{width:"100%",display:"flex",justifyContent:"space-between",alignItems:"center",background:"none",border:"none",borderTop:`1px solid ${T.border}`,padding:"12px 0",marginBottom:8,cursor:"pointer"}}>
                      <span style={{fontSize:11,fontWeight:700,letterSpacing:1.5,color:T.sub}}>TYPES TERMINÉS ({Object.values(incomeRules).filter(r=>r.archived).length})</span>
                      <span style={{fontSize:12,color:T.sub}}>{showArchived?"Masquer":"Afficher"}</span>
                    </button>
                    {showArchived&&Object.entries(incomeRules).filter(([,r])=>r.archived).map(([k,r])=>(
                      <IRRow key={k} k={k} r={r} incomeRules={incomeRules} setIR={setIR} onDeleteRule={deleteIncomeRule}
                        editingIR={editingIR} setEIR={setEIR} editingIRLabel={editingIRLabel} setEIRL={setEIRL}
                        envelopes={envelopes}/>
                    ))}
                  </>
                )}

                {/* ── Add new income type ── */}
                <div style={{background:T.card,borderRadius:14,padding:"14px 16px",border:`1px solid ${T.border}`,marginTop:8}}>
                  <div style={{fontSize:11,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:12}}>NOUVEAU TYPE DE REVENU</div>
                  <div style={{marginBottom:10}}>
                    <div style={{fontSize:11,color:T.sub,marginBottom:6}}>NOM</div>
                    <input value={newIRLabel} onChange={e=>setNIRL(e.target.value)} placeholder="Ex: Dividendes, Location..." style={{width:"100%",padding:"9px 12px",borderRadius:10,border:`1px solid ${T.border}`,background:T.bg,color:T.text,fontSize:14,outline:"none",boxSizing:"border-box"}}/>
                  </div>
                  <div style={{marginBottom:12}}>
                    <div style={{fontSize:11,color:T.sub,marginBottom:8}}>ICÔNE</div>
                    <div style={{display:"flex",gap:6,flexWrap:"wrap"}}>
                      <IconPicker value={newIRIcon} onChange={setNIRI}/>
                    </div>
                  </div>
                  <div style={{marginBottom:12}}>
                    <div style={{fontSize:11,color:T.sub,marginBottom:6}}>RÉPARTITION PAR DÉFAUT</div>
                    {envelopes.map(env=>(
                      <div key={env.id} style={{display:"flex",alignItems:"center",gap:10,marginBottom:6}}>
                        <span style={{width:8,height:8,borderRadius:"50%",background:env.color,flexShrink:0}}/>
                        <span style={{fontSize:12,color:T.text,flex:1}}>{env.label}</span>
                        <input type="number" min="0" max="100" value={newIRSplit[env.id]??0}
                          onChange={e=>setNIRS(s=>({...s,[env.id]:e.target.value}))}
                          style={{width:52,padding:"4px 8px",borderRadius:8,border:`1px solid ${T.border}`,background:T.bg,color:T.text,fontSize:13,fontWeight:700,outline:"none",textAlign:"center"}}/>
                        <span style={{fontSize:12,color:T.sub}}>%</span>
                      </div>
                    ))}
                    {(()=>{ const tot=Object.values(newIRSplit).reduce((a,v)=>a+(parseFloat(v)||0),0); return (
                      <div style={{fontSize:11,color:Math.round(tot)===100?T.isDark?"#34D399":T.greenText:T.danger,marginTop:4,fontWeight:700}}>{Math.round(tot)}% / 100%</div>
                    ); })()}
                  </div>
                  <button onClick={()=>{
                    if(!newIRLabel.trim()) return;
                    const tot=Object.values(newIRSplit).reduce((a,v)=>a+(parseFloat(v)||0),0);
                    if(Math.round(tot)!==100) return;
                    const k=uid();
                    const split=Object.fromEntries(Object.entries(newIRSplit).map(([k,v])=>[k,parseFloat(v)||0]));
                    setIR(r=>({...r,[k]:{label:newIRLabel.trim(),icon:newIRIcon,color:"#B4FF00",split}}));
                    setNIRL(""); setNIRI("cash"); setNIRS(Object.fromEntries(envelopes.map(e=>[e.id,0])));
                    fbFlash(setAIRF);
                  }} style={{width:"100%",padding:"10px 0",borderRadius:12,border:"none",background:addIRFeedback?"#34D399":T.accent,color:addIRFeedback?"#020303":T.accentBtn,fontSize:14,fontWeight:800,cursor:"pointer",transition:"all .2s"}}>
                    {addIRFeedback?"Ajouté !":"+ Ajouter ce type"}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* ══ RECURRING EXPENSES ═════════════════════════════════════════════ */}
      {tab==="recurring"&&(
        <div style={{flex:1,overflowY:"auto",paddingBottom:90}}>
          <div style={{padding:"52px 16px 0"}}>
            <div style={{fontSize:28,fontWeight:800,color:T.text,marginBottom:4}}>Récurrents</div>
            <div style={{fontSize:13,color:T.sub,marginBottom:20}}>Abonnements & factures fixes</div>

            {/* Summary */}
            {recurExp.filter(r=>r.active).length>0&&(
              <div style={{background:T.card,borderRadius:14,padding:"12px 16px",border:`1px solid ${T.border}`,marginBottom:20,display:"grid",gridTemplateColumns:"1fr 1fr",gap:10}}>
                <div>
                  <div style={{fontSize:10,color:T.sub,fontWeight:700,letterSpacing:1,marginBottom:3}}>TOTAL / MOIS</div>
                  <div style={{fontSize:18,fontWeight:800,color:T.danger}}>
                    {fmt(recurExp.filter(r=>r.active).reduce((a,r)=>{
                      if(r.period==="weekly") return a+r.amount*4.33;
                      if(r.period==="monthly") return a+r.amount;
                      if(r.period==="yearly") return a+r.amount/12;
                      return a;
                    },0))}
                  </div>
                </div>
                <div>
                  <div style={{fontSize:10,color:T.sub,fontWeight:700,letterSpacing:1,marginBottom:3}}>ACTIFS</div>
                  <div style={{fontSize:18,fontWeight:800,color:T.accentText}}>{recurExp.filter(r=>r.active).length}</div>
                </div>
              </div>
            )}

            {/* List */}
            {recurExp.length===0&&(
              <div style={{background:T.card,borderRadius:14,padding:32,textAlign:"center",color:T.sub,fontSize:14,border:`1px solid ${T.border}`,marginBottom:20}}>
                Aucune dépense récurrente
              </div>
            )}
            {recurExp.length>0&&(
              <div style={{marginBottom:20}}>
                {recurExp.map(re=>(
                  <RecurRow key={re.id} re={re} subcats={subcats} envelopes={envelopes}
                    onPay={payRecurExp} onToggle={toggleRecurExp} onDelete={deleteRecurExp}/>
                ))}
              </div>
            )}

            {/* Add new recurring */}
            <div style={{background:T.card,borderRadius:14,padding:"16px",border:`1px solid ${T.border}`}}>
              <div style={{fontSize:11,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:12}}>NOUVELLE DÉPENSE RÉCURRENTE</div>
              <input value={reLabel} onChange={e=>setREL(e.target.value)} placeholder="Nom (ex: Netflix, JIRAMA...)" style={{width:"100%",padding:"10px 12px",borderRadius:10,border:`1px solid ${T.border}`,background:T.bg,color:T.text,fontSize:14,outline:"none",boxSizing:"border-box",marginBottom:10}}/>
              <input value={reAmt} onChange={e=>setREA(e.target.value)} type="number" placeholder="Montant (Ar)" style={{width:"100%",padding:"10px 12px",borderRadius:10,border:`1px solid ${T.border}`,background:T.bg,color:T.text,fontSize:14,outline:"none",boxSizing:"border-box",marginBottom:10}}/>
              <div style={{fontSize:10,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:6}}>FRÉQUENCE</div>
              <div style={{display:"flex",gap:6,marginBottom:10}}>
                {RECUR_OPTIONS.filter(r=>r.id!=="none").map(ro=>(
                  <button key={ro.id} onClick={()=>setREP(ro.id)} style={{flex:1,padding:"7px 4px",borderRadius:10,border:`1px solid ${rePeriod===ro.id?T.chipBg:T.border}`,background:rePeriod===ro.id?T.chipBg:T.bg,color:rePeriod===ro.id?T.chipText:T.sub,fontSize:11,fontWeight:600,cursor:"pointer"}}>{ro.label.replace("Chaque ","")}</button>
                ))}
              </div>
              <div style={{fontSize:10,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:6}}>CATÉGORIE</div>
              <div style={{display:"flex",gap:5,flexWrap:"wrap",marginBottom:10}}>
                {subcats.filter(s=>s.envelopeId!=="tresorerie").map(sc=>{
                  const env=envelopes.find(e=>e.id===sc.envelopeId);
                  const active=reScId===sc.id;
                  return (
                    <button key={sc.id} onClick={()=>setRESC(sc.id)} style={{padding:"5px 10px",borderRadius:20,border:`1.5px solid ${active?env?.color||"#B4FF00":T.border}`,background:active?(env?.color||T.accent)+"22":T.bg,color:active?envTextColor(env?.color||T.accent):T.sub,fontSize:12,fontWeight:600,cursor:"pointer",display:"flex",alignItems:"center",gap:4}}>
                      <span style={{width:5,height:5,borderRadius:"50%",background:env?.color||T.sub,display:"inline-block"}}/>{sc.label}
                    </button>
                  );
                })}
              </div>
              <div style={{fontSize:10,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:6}}>PREMIÈRE ÉCHÉANCE</div>
              <input type="date" value={reNextDate} onChange={e=>setREND(e.target.value)} style={{width:"100%",padding:"10px 12px",borderRadius:10,border:`1px solid ${T.border}`,background:T.bg,color:T.text,fontSize:14,outline:"none",boxSizing:"border-box",marginBottom:12,colorScheme:"dark"}}/>
              <button onClick={()=>{ addRecurExp(); if(reLabel&&reAmt&&reScId){ fbFlash(setARF); } }} style={{width:"100%",padding:"12px 0",borderRadius:12,border:"none",background:addRecurFeedback?"#34D399":reLabel&&reAmt&&reScId?T.accent:T.muted,color:addRecurFeedback?"#020303":reLabel&&reAmt&&reScId?T.accentBtn:T.sub,fontSize:14,fontWeight:800,cursor:reLabel&&reAmt&&reScId?"pointer":"not-allowed",transition:"all .2s"}}>
                {addRecurFeedback?"Ajouté !":"+ Ajouter"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ══ BOTTOM NAV — MOBILE ONLY ══════════════════════════════════════════ */}
      {!isDesktop && (
      <div style={{position:"fixed",bottom:0,left:"50%",transform:"translateX(-50%)",width:"100%",maxWidth:430,background:T.isDark?"rgba(2,3,3,0.98)":"rgba(245,247,242,0.98)",backdropFilter:"blur(24px)",borderTop:`1px solid ${T.border}`,display:"flex",paddingBottom:18,paddingTop:10,zIndex:100}}>
        {NAV_ITEMS.map(t=>t.big?(
          <div key="add" style={{flex:1,display:"flex",justifyContent:"center"}}>
            <button onClick={()=>setTab("add")} style={{width:50,height:50,borderRadius:16,border:"none",cursor:"pointer",background:T.isDark?"linear-gradient(135deg,#B4FF00,#5FD34A)":"linear-gradient(135deg,#C4F013,#B8E800)",boxShadow:T.isDark?"0 4px 20px #B4FF0060":"0 4px 16px #C4F01350",display:"flex",alignItems:"center",justifyContent:"center",marginTop:-10}}>
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke={T.accentBtn} strokeWidth="2.5" strokeLinecap="round">
                <line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>
              </svg>
            </button>
          </div>
        ):(
          <button key={t.id} onClick={()=>setTab(t.id)} style={{flex:1,display:"flex",flexDirection:"column",alignItems:"center",gap:2,background:"none",border:"none",cursor:"pointer",position:"relative"}}>
            {t.svg(tab===t.id?T.accentText:T.sub)}
            {t.id==="recurring"&&recurExp.some(r=>r.active&&daysUntil(r.nextDate)<=3)&&(
              <span style={{position:"absolute",top:0,right:"18%",width:6,height:6,borderRadius:"50%",background:"#F87171"}}/>
            )}
            <span style={{fontSize:9,fontWeight:tab===t.id?700:400,color:tab===t.id?T.accentText:T.sub}}>{t.label}</span>
          </button>
        ))}
      </div>
      )}

      {/* ── URGENCE MODAL ── */}
      {urgencyModal&&(
        <div style={{position:"fixed",inset:0,background:"rgba(2,3,3,0.97)",zIndex:600,display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"flex-end",padding:"0 0 32px",fontFamily:"'Space Grotesk','Inter',-apple-system,sans-serif"}}>
          <div style={{width:"100%",maxWidth:430,background:T.card,borderRadius:"20px 20px 0 0",border:"1px solid #2A1010",overflow:"hidden"}}>

            {/* Header */}
            <div style={{background:T.isDark?"#1A0808":"#FEF2F2",borderBottom:"1px solid #2A1010",padding:"20px 20px 16px",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
              <div>
                <div style={{fontSize:16,fontWeight:800,color:T.danger}}><IcText n="siren" size={18} gap={8}>Urgence Trésorerie</IcText></div>
                <div style={{fontSize:12,color:"#3A6040",marginTop:3}}>Cette action sera tracée dans l'historique.</div>
              </div>
              <button onClick={()=>setUrgencyModal(null)} style={{background:"none",border:"none",color:"#3A6040",fontSize:22,cursor:"pointer"}}>×</button>
            </div>

            <div style={{padding:"20px"}}>

              {/* Étape 1 — Confirmation */}
              {urgencyModal.step==="confirm"&&(
                <>
                  <div style={{background:T.isDark?"#100808":"#FEF2F2",borderRadius:12,padding:"14px",border:"1px solid #2A1010",marginBottom:16,textAlign:"center"}}>
                    <div style={{marginBottom:6,color:T.danger}}><Ic n="alert" size={28}/></div>
                    <div style={{fontSize:14,fontWeight:700,color:T.danger,marginBottom:4}}>C'est vraiment une urgence ?</div>
                    <div style={{fontSize:12,color:T.sub,lineHeight:1.5}}>La Trésorerie est ta réserve de sécurité.<br/>Ne l'utilise que si c'est absolument nécessaire.</div>
                  </div>
                  <div style={{fontSize:10,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:6}}>DESCRIPTION DE L'URGENCE</div>
                  <input value={urgencyModal.label} onChange={e=>setUrgencyModal(u=>({...u,label:e.target.value}))}
                    placeholder="Ex : Médicaments urgents, Réparation…"
                    style={{width:"100%",padding:"11px 12px",borderRadius:10,border:`1px solid ${T.border}`,background:T.bg,color:T.text,fontSize:14,outline:"none",marginBottom:12,boxSizing:"border-box"}}/>
                  <div style={{fontSize:10,color:T.sub,fontWeight:700,letterSpacing:1.5,marginBottom:6}}>MONTANT</div>
                  <input type="number" value={urgencyModal.amt} onChange={e=>setUrgencyModal(u=>({...u,amt:e.target.value}))}
                    placeholder="0"
                    style={{width:"100%",padding:"11px 12px",borderRadius:10,border:`1px solid ${T.border}`,background:T.bg,color:T.danger,fontSize:18,fontWeight:800,outline:"none",marginBottom:20,boxSizing:"border-box"}}/>
                  <div style={{display:"flex",gap:10}}>
                    <button onClick={()=>setUrgencyModal(null)}
                      style={{flex:1,padding:"13px 0",borderRadius:12,border:`1px solid ${T.border}`,background:"none",color:T.sub,fontSize:14,fontWeight:700,cursor:"pointer"}}>
                      Annuler
                    </button>
                    <button onClick={()=>{
                      if(!urgencyModal.label.trim()||!parseFloat(urgencyModal.amt)) return;
                      setUrgencyModal(u=>({...u,step:"phrase",phraseInput:"",pinInput:"",pinError:false}));
                    }}
                      disabled={!urgencyModal.label.trim()||!parseFloat(urgencyModal.amt)}
                      style={{flex:2,padding:"13px 0",borderRadius:12,border:"none",background:urgencyModal.label.trim()&&parseFloat(urgencyModal.amt)?"#F87171":T.muted,color:urgencyModal.label.trim()&&parseFloat(urgencyModal.amt)?"#020303":T.sub,fontSize:14,fontWeight:800,cursor:"pointer"}}>
                      Oui, c'est urgent →
                    </button>
                  </div>
                </>
              )}

              {/* Étape 2 — Recopier la phrase */}
              {urgencyModal.step==="phrase"&&(()=>{
                const montantFmt = fmt(parseFloat(urgencyModal.amt)||0);
                const desc = urgencyModal.label.trim();
                const expectedPhrase = `J'ai vraiment besoin de ${montantFmt} pour ${desc}`;
                const phraseInput = urgencyModal.phraseInput||"";
                const normalize = s => s.toLowerCase().replace(/[\s'''`""„"']/g,"").replace(/[^\w]/g,"");
                const phraseOk = normalize(phraseInput) === normalize(expectedPhrase);
                return (
                  <>
                    <div style={{background:T.isDark?"#100808":"#FEF2F2",borderRadius:12,padding:"14px",border:"1px solid #2A1010",marginBottom:16}}>
                      <div style={{fontSize:11,color:T.sub,fontWeight:700,letterSpacing:1.2,marginBottom:8}}>RÉÉCRIS CETTE PHRASE</div>
                      <div style={{fontSize:14,fontWeight:700,color:T.danger,lineHeight:1.5,userSelect:"none"}}>
                        {expectedPhrase}
                      </div>
                    </div>
                    <textarea
                      value={phraseInput}
                      onChange={e=>setUrgencyModal(u=>({...u,phraseInput:e.target.value}))}
                      placeholder="Tape la phrase ici…"
                      rows={3}
                      style={{width:"100%",padding:"11px 12px",borderRadius:10,border:`1.5px solid ${phraseOk?"#34D399":phraseInput.length>0?"#F87171":T.border}`,background:T.bg,color:T.text,fontSize:13,outline:"none",marginBottom:16,boxSizing:"border-box",resize:"none",fontFamily:"inherit",lineHeight:1.5}}
                    />
                    {phraseInput.length>0&&!phraseOk&&(
                      <div style={{fontSize:11,color:T.danger,marginBottom:12,textAlign:"center"}}>
                        Pas encore correct — vérifie le montant et la description.
                      </div>
                    )}
                    <div style={{display:"flex",gap:10}}>
                      <button onClick={()=>setUrgencyModal(u=>({...u,step:"confirm"}))}
                        style={{flex:1,padding:"13px 0",borderRadius:12,border:`1px solid ${T.border}`,background:"none",color:T.sub,fontSize:14,fontWeight:700,cursor:"pointer"}}>
                        ← Retour
                      </button>
                      <button onClick={()=>{
                        if(!phraseOk) return;
                        setUrgencyModal(u=>({...u,step:"pin",pinInput:"",pinError:false}));
                      }}
                        disabled={!phraseOk}
                        style={{flex:2,padding:"13px 0",borderRadius:12,border:"none",background:phraseOk?"#F87171":T.muted,color:phraseOk?"#020303":T.sub,fontSize:14,fontWeight:800,cursor:phraseOk?"pointer":"not-allowed"}}>
                        Confirmer → PIN
                      </button>
                    </div>
                  </>
                );
              })()}

              {/* Étape 3 — PIN */}
              {urgencyModal.step==="pin"&&(
                <>
                  <div style={{textAlign:"center",marginBottom:24}}>
                    <div style={{fontSize:14,fontWeight:700,color:T.text,marginBottom:4}}>Confirme avec ton code PIN</div>
                    <div style={{fontSize:12,color:T.sub}}>Montant : <span style={{color:T.danger,fontWeight:700}}>{fmt(parseFloat(urgencyModal.amt)||0)}</span> — {urgencyModal.label}</div>
                  </div>
                  <div style={{display:"flex",gap:14,justifyContent:"center",marginBottom:28}}>
                    {[0,1,2,3].map(i=>(
                      <div key={i} style={{width:14,height:14,borderRadius:"50%",
                        background:i<(urgencyModal.pinInput?.length||0)?(urgencyModal.pinError?"#F87171":"#F87171"):"transparent",
                        border:`2px solid ${urgencyModal.pinError?"#F87171":i<(urgencyModal.pinInput?.length||0)?"#F87171":"#1E3D22"}`,
                        transition:"all .15s"}}/>
                    ))}
                  </div>
                  <div style={{display:"grid",gridTemplateColumns:"repeat(3,1fr)",gap:14,width:240,margin:"0 auto"}}>
                    {["1","2","3","4","5","6","7","8","9","","0","del"].map((k,i)=>{
                      if(k==="") return <div key={i}/>;
                      if(k==="del") return (
                        <button key={i} onClick={()=>setUrgencyModal(u=>({...u,pinInput:(u.pinInput||"").slice(0,-1)}))}
                          style={{height:56,borderRadius:"50%",border:"none",background:"none",color:"#E8FFD4",cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center"}}>
                          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#E8FFD4" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M21 4H8l-7 8 7 8h13a2 2 0 002-2V6a2 2 0 00-2-2z"/><line x1="18" y1="9" x2="12" y2="15"/><line x1="12" y1="9" x2="18" y2="15"/>
                          </svg>
                        </button>
                      );
                      return (
                        <button key={i} onClick={()=>{
                          const next = (urgencyModal.pinInput||"")+k;
                          if(next.length<=4) setUrgencyModal(u=>({...u,pinInput:next}));
                          if(next.length===4) setTimeout(()=>submitUrgency(next), 150);
                        }}
                          style={{height:56,width:56,borderRadius:"50%",border:`1px solid ${T.border}`,background:T.card,color:"#E8FFD4",fontSize:20,fontWeight:600,cursor:"pointer",margin:"0 auto"}}>
                          {k}
                        </button>
                      );
                    })}
                  </div>
                  <button onClick={()=>setUrgencyModal(u=>({...u,step:"phrase"}))}
                    style={{width:"100%",marginTop:20,padding:"11px 0",borderRadius:12,border:`1px solid ${T.border}`,background:"none",color:T.sub,fontSize:13,fontWeight:600,cursor:"pointer"}}>
                    ← Retour
                  </button>
                </>
              )}

              {/* Étape 3 — Done */}
              {urgencyModal.step==="done"&&(
                <div style={{textAlign:"center",padding:"20px 0"}}>
                  <div style={{marginBottom:12,color:"#5FD34A"}}><Ic n="check" size={44}/></div>
                  <div style={{fontSize:16,fontWeight:800,color:"#E8FFD4",marginBottom:4}}>Dépense enregistrée</div>
                  <div style={{fontSize:13,color:"#3A6040"}}>{fmt(parseFloat(urgencyModal.amt)||0)} déduits de la Trésorerie</div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {addDebtOpen&&<AddDebtModal
        key={addDebtOpen===true?"new":addDebtOpen.tx.id}
        debt={addDebtOpen===true?null:addDebtOpen}
        fmt={fmt}
        onCancel={()=>setAddDebtOpen(false)}
        onConfirm={addDebtOpen===true?addDebt:editDebt}
      />}

      {/* ── REPAY MODAL ── */}
      {repayDebt&&<RepayModal
        debt={repayDebt}
        envelopes={envelopes}
        bal={bal}
        fmt={fmt}
        onCancel={()=>setRepayDebt(null)}
        onConfirm={repay}
      />}

      {/* ── OVERDRAFT MODAL ── */}
      {overdraft&&<OverdraftModal
        overdraft={overdraft}
        envelopes={envelopes}
        bal={bal}
        fmt={fmt}
        onCancel={()=>setOverdraft(null)}
        onConfirm={(fb,lender)=>overdraft.onConfirm?overdraft.onConfirm(fb,lender):confirmOverdraft(fb,lender)}
      />}

      </div>
    </div>
  );
}
