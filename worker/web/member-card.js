/* 29 Nov 2026 10:51pm – MEMBER PAGE v6 (Karen's design, design/membership/member-page-v6-spec.md; owner: "start building v6 member
   page and make it live"). Swipe the memory card to load: tick who's playing (remembered next time), 5 light boxes in each player's
   colour on the card (room profile = room colour, others Arcade blue / yellow / green / purple, fixed per player slot), hold the card
   → it fills the phone → swipe up → it shoots into the TV (confetti, IN THE TV panel, SAVE SENT spot), each player Loading → Ready,
   all Ready = ✓ LOADED. Eyes with moods, little sounds, docked card when the card is off screen, empty-crew note, log-out confirm.
   Built at run time on top of the live page (design/member-v3.html stays as it is): this script replaces rows(), badge(), finale()
   and ldReset() of the page script and drives the SAME load as the old button (#ldb, hidden). Look copied from her prototype,
   scoped under .v6 / v6* names. Left out while pricing is on hold: Renew / HitPay, expiry nudge, LOCKED card. */
var V6CSS="#s-in.v6 #tierlab,#s-in.v6 #incard,#s-in.v6 #ldb,#s-in.v6 #plt,#s-in.v6 #v5c{display:none!important}\n"+
"#s-in.v6 #plh{display:flex;justify-content:space-between;align-items:baseline;font-size:16px!important}\n"+
"#plh .v6add{font:600 13px 'Chakra Petch',sans-serif;color:var(--ac);text-decoration:none;cursor:pointer}#plh .v6add small{color:#8f88a3;font-weight:400;margin-left:2px}#plh .v6add.full{color:#8f88a3}\n"+
"#s-in.v6 .pls .pl{display:flex;align-items:center;gap:12px;min-height:44px;cursor:pointer;-webkit-user-select:none;user-select:none}\n"+
"#s-in.v6 .pls .pl.off{opacity:.5}\n"+
"#s-in.v6 .pls .pl .av{box-shadow:0 0 0 2px #15141b,0 0 0 4px var(--pc,transparent)}#s-in.v6 .pls .pl.off .av{box-shadow:0 0 0 2px #15141b,0 0 0 4px color-mix(in srgb,var(--pc,transparent) 45%,transparent)}\n"+
"#s-in.v6 .pls .pl b{flex:1;display:flex;align-items:center;gap:7px;min-width:0}\n"+
".v6pen{flex:none;width:30px;height:30px;margin:-8px 0;border:0;padding:0;cursor:pointer;background:none;position:relative}.v6pen::before{content:'';position:absolute;left:9px;top:9px;width:12px;height:12px;opacity:.55;background:#cfc9de;-webkit-mask:url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 20h9'/%3E%3Cpath d='M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z'/%3E%3C/svg%3E\") center/contain no-repeat;mask:url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 20h9'/%3E%3Cpath d='M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z'/%3E%3C/svg%3E\") center/contain no-repeat}\n"+
".v6tk{width:26px;height:26px;flex:none;border-radius:2px;border:1.5px solid rgba(255,255,255,.3);background:none;cursor:pointer;position:relative;transition:background .15s,border-color .15s;padding:0}\n"+
".v6tk.on{background:var(--ac);border-color:var(--ac);box-shadow:0 0 12px color-mix(in srgb,var(--ac) 45%,transparent)}.v6tk.on::after{content:'';position:absolute;left:8px;top:3px;width:6px;height:12px;border:solid #fff;border-width:0 2.5px 2.5px 0;rotate:45deg}\n"+
"#s-in.v6 .pls .pl .bd{display:none}.ph.v6sent #s-in .pls .v6tk{display:none}.ph.v6sent #s-in .pls .pl .bd{display:inline-flex}.ph.v6sent #s-in .pls .pl.off .bd{opacity:.5}\n"+
".v6emp{display:none;margin:2px 0 6px;padding:12px;border-radius:2px;border:1px dashed rgba(255,255,255,.18);font-size:12.5px;line-height:1.45;color:#a39cb6}.v6emp a{color:var(--ac);font-weight:600;white-space:nowrap;cursor:pointer}.ph.v6empty .v6emp{display:block}\n"+
/* the memory card */
".v6mc{position:relative;width:150px;aspect-ratio:220/290}\n"+
".v6mc svg.v6sh{position:absolute;inset:0;width:100%;height:100%;overflow:visible;filter:drop-shadow(0 18px 24px rgba(0,0,0,.55)) drop-shadow(0 0 22px color-mix(in srgb,var(--ac) 25%,transparent))}\n"+
".v6mc svg.v6sh path{fill:#1c1b21;stroke:rgba(255,255,255,.16);stroke-width:1.2;vector-effect:non-scaling-stroke}\n"+
".v6mc .lab{position:absolute;left:8.2%;right:10.9%;top:6.2%;height:31%;border-radius:8px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:7px;background:linear-gradient(180deg,color-mix(in srgb,var(--ac) 80%,#fff),var(--ac));box-shadow:inset 0 1px 0 rgba(255,255,255,.35)}\n"+
".v6mc .ey{display:flex;gap:13px}.v6mc .ey i{width:6px;height:11px;border-radius:3px;background:#120f16;transition:transform .18s ease}\n"+
".v6mc .nm{font:7px 'Press Start 2P';letter-spacing:.08em;color:#fff;max-width:90%;text-align:center;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n"+
".v6mc .v6bk{position:absolute;left:14%;right:14%;top:47%;height:24%;display:flex;gap:4px}.v6mc .v6bk i{flex:1;border-radius:3px;background:rgba(255,255,255,.06);box-shadow:inset 0 0 0 1px rgba(255,255,255,.05)}\n"+
".v6mc .v6bk i.on{background:var(--g);box-shadow:0 0 10px var(--g)}.v6mc .v6bk i.flk{animation:v6flk .9s ease-out both}\n"+
"@keyframes v6flk{0%{opacity:.25;box-shadow:none}10%{opacity:.7;box-shadow:0 0 6px var(--g)}16%{opacity:.35;box-shadow:none}30%{opacity:.85;box-shadow:0 0 8px var(--g)}38%{opacity:.6}55%,100%{opacity:1;box-shadow:0 0 10px var(--g)}}\n"+
".v6mc .pn{position:absolute;left:14%;right:14%;bottom:6%;height:11%;display:flex;gap:3px;padding:4px;border-radius:3px;background:#0c0b0f}.v6mc .pn i{flex:1;border-radius:1px;background:linear-gradient(180deg,#e9c86f,#9c7c34)}\n"+
".v6mc .ey.l i{transform:translateX(-5px)}.v6mc .ey.r i{transform:translateX(5px)}.v6mc .ey.u i{transform:translateY(-4px)}.v6mc .ey.d i{transform:translateY(3px)}.v6mc .ey.b i{transform:scaleY(.1)}\n"+
".v6mc .ey.wl i:first-child,.v6mc .ey.wr i:last-child{transform:scaleY(.12)}.v6mc .ey.sq i{transform:scaleY(.45)}.v6mc .ey.wd i{transform:scale(1.35)}\n"+
".v6mc .ey.hap i{width:10px;height:7px;margin:0 -2px;border-radius:10px 10px 0 0;background:transparent!important;border:2.5px solid #120f16;border-bottom:0;box-sizing:border-box;transform:translateY(2px)}\n"+
".v6mc .ey.x i{transform:translateX(3px)}.v6mc .ey.x i:last-child{transform:translateX(-3px)}.v6mc .ey.lr i{animation:v6lr .9s ease-in-out}@keyframes v6lr{25%{transform:translateX(-4px)}75%{transform:translateX(4px)}}\n"+
".ph.v6black .v6mc svg.v6sh path{fill:#0d0c0f;stroke:#e9c86f}.ph.v6black .v6mc .lab{background:linear-gradient(180deg,#fbeec4,#c7a457)}.ph.v6black .v6mc .nm{color:#1b1406}\n"+
/* stage under the players */
".v6stage{display:flex;justify-content:center;margin:28px 0 50px;height:150px;position:relative;flex-shrink:0}.v6stage .v6mc{width:112px;touch-action:none;cursor:grab}\n"+
".v6stage .blk{display:none;position:absolute;left:0;right:0;top:-20px;text-align:center;font:7px 'Press Start 2P';letter-spacing:.14em;color:#e9c86f}.ph.v6black .v6stage .blk{display:block}\n"+
".v6stage .hint2{position:absolute;bottom:-40px;left:50%;translate:-50% 0;white-space:nowrap;padding:8px 12px;font:7.5px 'Press Start 2P';letter-spacing:.12em;color:#fff;border:1.5px solid var(--ac);border-radius:2px;background:color-mix(in srgb,var(--ac) 14%,#0b0a0f);box-shadow:0 0 14px color-mix(in srgb,var(--ac) 35%,transparent);animation:v6hp 1.8s ease-in-out infinite;transition:opacity .3s;pointer-events:none}\n"+
"@keyframes v6hp{50%{box-shadow:0 0 22px color-mix(in srgb,var(--ac) 60%,transparent)}}\n"+
".v6stage .chev{position:absolute;top:-24px;left:50%;translate:-50% 0;display:flex;flex-direction:column;align-items:center;z-index:2;pointer-events:none}\n"+
".v6stage .chev i,.v6ov .arr i{width:12px;height:12px;border-left:2.5px solid var(--ac);border-top:2.5px solid var(--ac);rotate:45deg;margin-top:-5px;opacity:.15;animation:v6ar 1.2s infinite}.v6stage .chev i:nth-child(1),.v6ov .arr i:nth-child(1){animation-delay:.4s}.v6stage .chev i:nth-child(2),.v6ov .arr i:nth-child(2){animation-delay:.2s}\n"+
"@keyframes v6ar{0%,100%{opacity:.15}40%{opacity:1}}\n"+
"#v6card{animation:v6nudge 3.2s ease-in-out infinite}@keyframes v6nudge{0%,62%,100%{transform:none}72%{transform:translateY(-14px)}80%{transform:translateY(-14px)}90%{transform:none}}\n"+
".v6stage .thumb{position:absolute;left:50%;top:58%;width:34px;height:34px;margin-left:-6px;z-index:3;pointer-events:none;border-radius:50%;background:radial-gradient(circle,rgba(255,255,255,.85) 0 35%,rgba(255,255,255,.25) 36% 60%,transparent 61%);opacity:0;animation:v6th 3.2s ease-in-out infinite}\n"+
"@keyframes v6th{0%,50%{opacity:0;transform:translateY(10px) scale(.8)}56%{opacity:1;transform:none}72%{opacity:1;transform:translateY(-40px)}82%{opacity:0;transform:translateY(-55px)}100%{opacity:0}}\n"+
".v6stage .slot{position:absolute;left:50%;top:0;width:112px;aspect-ratio:220/290;translate:-50% 0;display:none;align-items:center;justify-content:center;flex-direction:column;gap:8px;text-align:center;cursor:pointer}\n"+
".v6stage .slot svg{position:absolute;inset:0;width:100%;height:100%}.v6stage .slot svg path{fill:none;stroke:var(--ac);stroke-width:1.6;stroke-dasharray:6 6;vector-effect:non-scaling-stroke}\n"+
".v6stage .slot b{font:7px 'Press Start 2P';color:var(--ac);letter-spacing:.1em;position:relative}.v6stage .slot span{font-size:9.5px;color:#cfc9de;padding:0 8px;line-height:1.35;position:relative}\n"+
".ph.v6sent .v6stage .v6mc{display:none}.ph.v6sent .v6stage .slot{display:flex}.ph.v6sent .v6stage .hint2,.ph.v6sent .v6stage .chev,.ph.v6sent .v6stage .thumb{opacity:0;display:none}\n"+
".ph.v6ok .v6stage .slot svg path{stroke:#4ade80}.ph.v6ok .v6stage .slot b,.ph.v6ok .v6done b{color:#4ade80}\n"+
".ph.v6none .v6stage .v6mc,.ph.v6none .v6dk .v6mc,.ph.v6nokey .v6stage .v6mc{filter:grayscale(.85) brightness(.55);animation:none}.ph.v6none .v6stage .chev,.ph.v6none .v6stage .thumb,.ph.v6nokey .v6stage .chev,.ph.v6nokey .v6stage .thumb{display:none}\n"+
".ph.v6none .v6stage .hint2,.ph.v6nokey .v6stage .hint2{animation:none;border-color:rgba(255,255,255,.2);background:none;box-shadow:none;color:#8f88a3}\n"+
/* docked card when the card is off screen */
".v6dock{position:absolute;left:0;right:0;bottom:0;height:150px;z-index:5;pointer-events:none;transition:opacity .3s}.v6dock::before{content:'';position:absolute;inset:0;background:linear-gradient(180deg,transparent,rgba(11,10,15,.92) 40%,#0b0a0f 75%)}\n"+
".v6dk{position:absolute;z-index:7;left:50%;bottom:-66px;translate:-50% 0;pointer-events:auto;touch-action:none;cursor:grab;transition:transform .45s cubic-bezier(.2,1.4,.4,1),opacity .3s}.v6dk .v6mc{width:118px;animation:v6bob 2.4s ease-in-out infinite}@keyframes v6bob{50%{transform:translateY(-7px)}}\n"+
".v6hint{position:absolute;left:0;right:0;bottom:118px;text-align:center;font:8px 'Press Start 2P';letter-spacing:.12em;color:#f4f1fb;z-index:6;pointer-events:none;transition:opacity .3s}\n"+
".ph.v6cardin .v6dk,.ph:not(.v6in) .v6dk{transform:translateY(200px);pointer-events:none}.ph.v6cardin .v6dock,.ph.v6cardin .v6hint,.ph:not(.v6in) .v6dock,.ph:not(.v6in) .v6hint,.ph.v6sent .v6dock,.ph.v6sent .v6hint,.ph.v6sent .v6dk,.ph.v6nokey .v6dock,.ph.v6nokey .v6hint,.ph.v6nokey .v6dk{opacity:0;pointer-events:none}\n"+
/* full-screen held card */
".v6ov{position:absolute;inset:0;z-index:30;display:flex;align-items:center;justify-content:center;background:rgba(5,4,8,.9);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);opacity:0;pointer-events:none;transition:opacity .25s;touch-action:none}\n"+
".v6ov.on{opacity:1;pointer-events:auto}.v6ov::before{content:'';position:absolute;left:0;right:0;top:0;height:40%;background:radial-gradient(70% 60% at 50% 0%,color-mix(in srgb,var(--ac) 35%,transparent),transparent);opacity:.5;transition:opacity .2s}.v6ov.ready::before{opacity:1}\n"+
".v6big{position:relative;--g:0;margin-top:70px;z-index:2;isolation:isolate}.v6big .v6mc{width:min(74vw,290px)}.v6big .v6mc svg.v6sh{filter:drop-shadow(0 16px 24px rgba(0,0,0,.55))}\n"+
".v6big .glow{position:absolute;inset:-18%;border-radius:50%;z-index:-1;background:radial-gradient(closest-side,color-mix(in srgb,var(--ac) 70%,transparent),transparent);opacity:calc(.25 + var(--g)*.75);transform:scale(calc(.8 + var(--g)*.4))}\n"+
".v6big .v6mc .nm{font-size:14px}.v6big .v6mc .ey{gap:26px}.v6big .v6mc .ey i{width:12px;height:22px;border-radius:5px}.v6big .v6mc .lab{border-radius:14px;gap:14px}\n"+
".v6big.drag{transition:none}.v6big:not(.drag){transition:transform .4s cubic-bezier(.2,1.4,.4,1)}\n"+
".v6ov.on:not(.moving):not(.going) .v6big .v6mc{animation:v6eager 1.6s ease-in-out .35s infinite}@keyframes v6eager{0%,60%,100%{transform:none}12%{transform:translateY(-16px)}24%{transform:translateY(-2px)}36%{transform:translateY(-16px)}48%{transform:none}}\n"+
".v6ov.on .v6big .v6mc .ey i{transform:translateY(-5px)}.v6ov.ready .v6big .v6mc .ey i{transform:translateY(-5px) scaleY(.35)}\n"+
".v6ov .otop{position:absolute;z-index:5;top:44px;left:0;right:0;text-align:center;display:flex;flex-direction:column;align-items:center}.v6ov .arr{display:flex;flex-direction:column;align-items:center;margin-bottom:12px}.v6ov .arr i{width:16px;height:16px;border-width:3px;margin-top:-6px;opacity:.2}\n"+
".v6ov.ready .arr i{opacity:1;animation:none}.v6ov .otop b{font:9px 'Press Start 2P';letter-spacing:.12em;color:#fff}.v6ov.ready .otop b{color:var(--ac)}\n"+
".v6ov .otrack{width:170px;height:4px;margin:12px auto 0;border-radius:2px;background:rgba(255,255,255,.12);overflow:hidden}.v6ov .otrack i{display:block;height:100%;background:var(--ac);transform:scaleX(0);transform-origin:left;box-shadow:0 0 10px var(--ac)}\n"+
".v6ov .obot{position:absolute;bottom:40px;left:0;right:0;text-align:center;font-size:12px;color:#6f6880}.v6ov.going .otop,.v6ov.going .obot{opacity:0;transition:opacity .2s}\n"+
".v6done{position:absolute;left:0;right:0;bottom:30px;text-align:center;z-index:6;opacity:0;transition:opacity .4s;pointer-events:none}.v6done b{display:block;font:9px 'Press Start 2P';color:var(--ac);letter-spacing:.12em;margin-bottom:8px}.v6done span{font-size:13px;color:#cfc9de}\n"+
".ph.v6sent:not(.v6cardin) .v6done{opacity:1}\n"+
".v6cf{position:absolute;inset:0;width:100%;height:100%;z-index:44;pointer-events:none}\n"+
".v6flash{position:absolute;inset:0;z-index:21;pointer-events:none;background:radial-gradient(60% 30% at 50% 0%,color-mix(in srgb,var(--ac) 60%,transparent),transparent);opacity:0}\n"+
".v6toast{position:absolute;translate:-50% -50%;width:max-content;max-width:170px;text-align:center;line-height:1.4;z-index:45;padding:12px 16px;border-radius:2px;background:#f4f1fb;color:#0b0a0f;font:600 12px 'Chakra Petch',sans-serif;letter-spacing:.1em;text-transform:uppercase;opacity:0;pointer-events:none;transition:opacity .2s;box-shadow:0 10px 30px rgba(0,0,0,.5)}.v6toast.on{opacity:1}\n"+
".v6tvp{position:absolute;left:12px;right:12px;top:10px;z-index:43;display:flex;align-items:center;gap:12px;padding:10px 12px;border-radius:4px;background:#14131a;border:1px solid rgba(255,255,255,.12);box-shadow:0 16px 40px rgba(0,0,0,.55);transform:translateY(-140%);transition:transform .45s cubic-bezier(.2,1.2,.3,1)}.v6tvp.on{transform:none}\n"+
".v6tvp .tvs{position:relative;width:76px;height:46px;flex:none;border-radius:3px;background:#050407;border:2px solid #2b2933;overflow:hidden}.v6tvp .tvr{position:absolute;left:50%;top:6px;translate:-50% 0;width:30px;height:6px;border-radius:2px;background:#1c1b21;border:1px solid rgba(255,255,255,.2)}\n"+
".v6tvp .tvc{position:absolute;left:50%;top:-30px;width:18px;height:24px;margin-left:-9px;border-radius:2px 5px 2px 2px;background:var(--ac);box-shadow:0 0 10px var(--ac)}.v6tvp.on .tvc{animation:v6tvin 1.1s cubic-bezier(.5,0,.3,1) .25s both}@keyframes v6tvin{0%{top:-30px}60%{top:10px}75%{top:7px}100%{top:8px;height:6px;opacity:.9}}\n"+
".v6tvp.on .tvs{animation:v6tvg .6s ease-out 1.3s both}@keyframes v6tvg{to{border-color:var(--ac);box-shadow:0 0 14px color-mix(in srgb,var(--ac) 60%,transparent)}}.v6tvp .tvt{display:flex;flex-direction:column;gap:4px}.v6tvp .tvt b{font:8px 'Press Start 2P';letter-spacing:.12em;color:var(--ac)}.v6tvp .tvt span{font-size:13px;color:#cfc9de}\n"+
".v6foot{display:flex;justify-content:space-between;margin:14px 0 0;font-size:13.5px}.v6foot a{text-decoration:none;cursor:pointer}\n"+
".v6pop{position:absolute;left:16px;right:16px;top:50%;z-index:41;padding:22px 18px 18px;border-radius:4px;background:#14131a;border:1px solid rgba(255,255,255,.12);box-shadow:0 24px 60px rgba(0,0,0,.6);transform:translateY(-50%) scale(.94);opacity:0;pointer-events:none;transition:transform .25s,opacity .25s}.v6pop.on{transform:translateY(-50%);opacity:1;pointer-events:auto}\n"+
".v6pop h3{margin:0 0 6px;font-size:19px}.v6pop p{margin:0 0 12px;color:#a39cb6;font-size:13px;line-height:1.45}.v6pop .sx{position:absolute;top:10px;right:10px;width:36px;height:36px;border:0;background:none;color:#8f88a3;font-size:18px;cursor:pointer}.v6pop .b2{margin-top:10px}\n"+
".v6s,.v6s *{-webkit-user-select:none;user-select:none;-webkit-touch-callout:none}\n"+
"#v6thw{margin-top:14px}#v6thw .lb{margin:0 0 8px}.v6th{display:flex;flex-wrap:wrap;gap:8px}.v6th button{height:36px;padding:0 14px;border-radius:2px;border:1.5px solid rgba(255,255,255,.18);background:none;color:#f4f1fb;font:600 13px 'Chakra Petch',sans-serif;cursor:pointer}\n"+
".v6th button.on{border-color:var(--ac);background:color-mix(in srgb,var(--ac) 16%,transparent);box-shadow:0 0 12px color-mix(in srgb,var(--ac) 30%,transparent)}.v6th button small{font-weight:400;color:#8f88a3;margin-left:6px}\n"+
".v6tn{display:block;font:400 11px 'Chakra Petch',sans-serif;color:#8f88a3;margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n"+
"@media (prefers-reduced-motion:reduce){#v6card,.v6stage .thumb,.v6stage .chev i,.v6stage .hint2,.v6dk .v6mc,.v6mc .v6bk i.flk,.v6ov.on .v6big .v6mc{animation:none!important}}";
var V6P="M12,0 H180 Q185,0 188.5,3.5 L216.5,31.5 Q220,35 220,40 V60 H219 Q216.5,60 216.5,62.5 V75.5 Q216.5,78 219,78 H220 V278 Q220,290 208,290 H12 Q0,290 0,278 V104 H3 Q7,104 7,100 V58 Q7,54 3,54 H0 V12 Q0,0 12,0 Z";
var V6PAL=['#00b4ff','#ffd400','#00e676','#a259ff'],V6={on:false,sent:false,lit:null,tk:null,H:0};
function v6card(){return '<svg class="v6sh" viewBox="-1 -1 222 292" preserveAspectRatio="none" aria-hidden="true"><path d="'+V6P+'"/></svg><div class="lab"><span class="ey"><i></i><i></i></span><span class="nm"></span></div><div class="v6bk"><i></i><i></i><i></i><i></i><i></i></div><div class="pn"><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i></div>'}
function v6ph(){return document.querySelector('.ph')}
/* player colours: room profile = room colour; players Arcade colours by slot number (p1 blue, p2 yellow …), no two the same */
function v6cols(){var c={main:getComputedStyle(document.documentElement).getPropertyValue('--ac').trim()||'#f5c400'},used=[];if(!M)return c;
 M.players.forEach(function(p){var n=(+String(p.slot).slice(1)||1)-1,k=V6PAL[n%4];if(used.indexOf(k)>-1)k=V6PAL.filter(function(x){return used.indexOf(x)<0})[0]||k;used.push(k);c[p.slot]=k});return c}
function v6key(){return M?'r2.v6t.'+(M.phone||M.crew||''):''}
function v6restore(){if(!M||V6.tk===v6key())return;V6.tk=v6key();try{var v=JSON.parse(localStorage.getItem(V6.tk)||'null');if(v)Object.keys(v).forEach(function(k){if(k==='main'||M.players.some(function(p){return p.slot===k}))TICK[k]=v[k]?1:0})}catch(e){}}
function v6save(){try{if(M)localStorage.setItem(v6key(),JSON.stringify(TICK))}catch(e){}}
/* the page's own functions, v6 versions */
function badge(s){return '<span class="bd" data-st="waiting" data-p>Waiting</span><button type="button" class="v6tk'+(TICK[s]?' on':'')+'" data-k="'+esc(s)+'" aria-label="'+(TICK[s]?'Playing':'Not playing')+'" aria-pressed="'+(TICK[s]?'true':'false')+'"></button>'}
function rows(){LIVE=canLoad();v6build();v6restore();var mainok=!RS||RS.mainok!==false,C=v6cols(),n=M.players.length,full=n>=M.max;
 $('plh').innerHTML='<span>Who’s playing?</span><a class="v6add'+(full?' full':'')+'" id="v6add">'+(full?'Crew full <small>'+n+'/'+M.max+'</small>':'+ Add player <small>'+n+'/'+M.max+'</small>')+'</a>';
 var out='';if(TICK.main==null)TICK.main=1;if(!mainok)TICK.main=0;
 if(mainok&&RNM)out+='<div class="pl rm'+(TICK.main?'':' off')+'" data-s="main" data-k="main" style="--pc:'+C.main+'"><div class="av pic">'+(RAV?'<img src="'+RAV+'" alt="">':esc(RNM.charAt(0)))+'</div><b>'+esc(RNM)+' profile</b>'+badge('main')+'</div>';
 M.players.forEach(function(p){if(TICK[p.slot]==null)TICK[p.slot]=1;out+='<div class="pl'+(TICK[p.slot]?'':' off')+'" data-s="'+esc(p.slot)+'" data-k="'+esc(p.slot)+'" data-n="'+esc(p.shown)+'" style="--pc:'+C[p.slot]+'"><div class="av g"'+(p.av?'':' style="background:'+C[p.slot]+'"')+'>'+face(p)+'</div><b><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0">'+esc(p.shown)+v6thName(p)+'</span><button type="button" class="v6pen" data-pen="'+esc(p.slot)+'" aria-label="Edit '+esc(p.shown)+'"></button></b>'+badge(p.slot)+'</div>'});
 $('pls').innerHTML=out;$('nokey').hidden=!(ROOM&&!KEY);$('routw').hidden=!LIVE;var ph=v6ph();ph.classList.toggle('v6empty',!n);ph.classList.toggle('v6nokey',!LIVE);
 if(LD&&V6.sent)document.querySelectorAll('#pls .pl.off [data-p]').forEach(function(e){e.textContent='Skipped'});v6bars();v6state()}
function ldReset(t){LD=false;busy($('ldb'),0,t||'Load saves on the TV');v6unsend()}
function finale(){var ph=v6ph();ph.classList.add('v6ok');var s=$('v6slot');s.querySelector('b').textContent='✓ LOADED';s.querySelector('span').textContent='Grab the controller and pick your profile on the TV.';
 var d=$('v6done');d.querySelector('b').textContent='✓ ALL SAVES LOADED';d.querySelector('span').textContent='Grab the controller – have fun!';
 v6snd([784,1047],.1,.12);if(navigator.vibrate)navigator.vibrate([15,60,15]);LD=false;if(M)paintPassport()}
function v5card(){v6build();if(!M)return;v6bars();document.querySelectorAll('.v6mc .nm').forEach(function(e){e.textContent=String(M.crew||'').toUpperCase()});
 var V=(M.rooms||[]).map(function(k){return k==='maximillion'?'max':k}).concat(['kaeden']).filter(function(k,i,a){return a.indexOf(k)===i});v6ph().classList.toggle('v6black',V.length>=7)}
function mcPhone(r){v5card()}
/* build the v6 pieces once */
function v6build(){if(V6.on)return;var si=$('s-in'),ph=v6ph();if(!si||!ph)return;V6.on=true;si.classList.add('v6');ph.classList.add('v6s');
 var st=document.createElement('style');st.textContent=V6CSS;document.head.appendChild(st);
 var pl=$('pls'),emp=document.createElement('div');emp.className='v6emp';emp.innerHTML='Add your crew so everyone gets their own name and saves on the PS4. <a id="v6empb">+ Add player</a>';pl.parentNode.insertBefore(emp,pl.nextSibling);
 var sg=document.createElement('div');sg.className='v6stage';sg.innerHTML='<div class="chev" aria-hidden="true"><i></i><i></i><i></i></div><div class="thumb" aria-hidden="true"></div><div class="v6mc" id="v6card" role="button" tabindex="0" aria-label="Your memory card – hold and swipe up to load your saves on the TV">'+v6card()+'</div><div class="blk">★ BLACK EDITION · ALL 7 ROOMS</div><div class="hint2" id="v6h2">HOLD &amp; SWIPE UP TO LOAD</div>'+
  '<div class="slot" id="v6slot"><svg viewBox="-1 -1 222 292" preserveAspectRatio="none" aria-hidden="true"><path d="'+V6P+'"/></svg><b>SAVE SENT</b><span>Your card is in the TV. Look at the screen!</span></div>';
 var e4=$('e4');e4.parentNode.insertBefore(sg,e4);var pp=si.querySelector('.pp');if(pp)sg.parentNode.insertBefore(pp,e4.nextSibling.nextSibling||null);
 var lo=$('lo');if(lo&&lo.parentNode){var f=document.createElement('p');f.className='v6foot';f.innerHTML='<a href="https://wa.me/6591625767?text=Hi%20Round2%2C%20I%20need%20help%20with%20my%20membership" target="_blank" rel="noopener" style="color:#4ade80">Need help? WhatsApp us</a>';lo.parentNode.parentNode.insertBefore(f,lo.parentNode);lo.style.color='var(--ac)';lo.textContent='Log out';f.appendChild(lo);}
 var x=document.createElement('div');x.innerHTML='<div class="v6dock"></div><div class="v6hint" id="v6hint">SWIPE UP TO LOAD</div><div class="v6dk" id="v6dk"><div class="v6mc">'+v6card()+'</div></div>'+
  '<div class="v6done" id="v6done"><b>SAVE SENT</b><span>Look at the TV – your saves are loading</span></div>'+
  '<div class="v6ov" id="v6ov"><div class="otop"><div class="arr"><i></i><i></i><i></i></div><b id="v6olab">SWIPE UP TO SEND TO THE TV</b><div class="otrack"><i id="v6obar"></i></div></div><div class="v6big" id="v6big"><div class="glow"></div><div class="v6mc">'+v6card()+'</div></div><div class="obot">Let go to cancel</div></div>'+
  '<canvas class="v6cf" id="v6cf"></canvas><div class="v6flash" id="v6flash"></div><div class="v6toast" id="v6toast"></div>'+
  '<div class="v6tvp" id="v6tvp" aria-hidden="true"><div class="tvs"><div class="tvr"></div><div class="tvc"></div></div><div class="tvt"><b>IN THE TV</b><span id="v6tvtx"></span></div></div>'+
  '<div class="v6pop" id="v6out" role="dialog" aria-modal="true" aria-labelledby="v6outh"><button class="sx" aria-label="Close" data-v6x>✕</button><h3 id="v6outh">Log out?</h3><p>Your saves stay safe. Log in again with your phone number and PIN.</p><button class="b1" id="v6outgo">Log out</button><button class="b2" data-v6x>Stay logged in</button></div>';
 while(x.firstChild)ph.appendChild(x.firstChild);
 var ppw=$('ppw');if(ppw){var tw=document.createElement('div');tw.id='v6thw';tw.hidden=true;tw.innerHTML='<div class="lb">PS4 theme</div><div class="v6th" id="v6th" role="radiogroup" aria-label="PS4 theme"></div>';ppw.parentNode.insertBefore(tw,ppw.nextSibling)
  $('v6th').addEventListener('click',function(e){var b=e.target.closest('[data-th]');if(!b)return;var k=b.dataset.th;V6.thSel=k;v6thPaint();
   if(SH&&SH!=='new'&&SH!=='crew'&&SH!=='join'){var sl=SH;api({act:'player',slot:sl,theme:k}).then(function(r){if(r.error){msg('e5',r.error);return}show(r,1)})}})}
 if(ROOM)fetch('/m/themes?room='+encodeURIComponent(ROOM)).then(function(r){return r.json()}).then(function(r){V6.themes=(r&&r.themes)||[];if(M)rows()}).catch(function(){});
 $('v6tvtx').textContent=RNM?'Your card is in '+RNM+'’s PS4':'Your card is in the PS4';
 /* rows: tap a row = tick / untick (the page's own handler); the pencil = edit */
 pl.addEventListener('click',function(e){var p=e.target.closest('[data-pen]');if(p){e.stopPropagation();e.preventDefault();if(!V6.sent)openSheet(p.dataset.pen);return}
  var r=e.target.closest('[data-k]');if(r&&!LD&&!V6.sent){var k=r.dataset.k;setTimeout(function(){v6snd([TICK[k]?880:520],0,.06);if(navigator.vibrate)navigator.vibrate(8)},0)}},true);
 $('plh').addEventListener('click',function(e){if(!e.target.closest('#v6add'))return;e.preventDefault();if(V6.sent)return;if(M&&M.players.length>=M.max){v6toast('Your crew is full ('+M.max+' players)',$('v6add'));return}openSheet('new')});
 $('v6empb').onclick=function(e){e.preventDefault();openSheet('new')};
 $('lo').onclick=function(e){e.preventDefault();v6pop('v6out')};$('v6outgo').onclick=function(){v6shut();out()};
 document.querySelectorAll('[data-v6x]').forEach(function(b){b.onclick=v6shut});$('shb').addEventListener('click',v6shut);
 $('v6slot').onclick=function(){if(v6ph().classList.contains('v6ok')&&!LD)v6unsend()};
 v6drag($('v6card'));v6drag($('v6dk'));
 $('v6card').addEventListener('keydown',function(e){if(e.key==='Enter'||e.key===' '){e.preventDefault();if(v6can($('v6card')))v6send()}});
 var ov=$('v6ov');ov.addEventListener('pointerdown',function(e){if(V6.sent)return;V6.drag=true;V6STEP=0;try{ov.setPointerCapture(e.pointerId)}catch(_){}V6.y0=e.clientY;V6.dy=0;V6.t0=performance.now();$('v6big').classList.add('drag')});
 ov.addEventListener('pointermove',function(e){if(!V6.drag)return;var dy=e.clientY-V6.y0;ov.classList.toggle('moving',Math.abs(dy)>10);if(dy>0)dy=dy/3;V6.dy=dy;v6setb(dy);v6prog(-dy/(V6.H*.22))});
 ov.addEventListener('pointerup',v6up);ov.addEventListener('pointercancel',v6up);ph.addEventListener('contextmenu',function(e){if(e.target.closest('.v6mc,.v6ov'))e.preventDefault()});
 var IN={};var io=new IntersectionObserver(function(es){es.forEach(function(e){IN[e.target.id]=e.isIntersecting&&e.intersectionRatio>.6});ph.classList.toggle('v6cardin',!!(IN.v6card||IN.v6slot))},{root:si,threshold:[0,.6,1]});io.observe($('v6card'));io.observe($('v6slot'));
 new MutationObserver(function(){ph.classList.toggle('v6in',si.classList.contains('show'))}).observe(si,{attributes:true,attributeFilter:['class']});ph.classList.toggle('v6in',si.classList.contains('show'));
 v6eyes()}
function v6state(){var ph=v6ph(),none=!Object.keys(TICK).some(function(k){return TICK[k]&&document.querySelector('#pls [data-s="'+k+'"]')});ph.classList.toggle('v6none',none);
 var h=!LIVE?'SCAN THE CODE ON THE TV TO LOAD':none?'TICK A PLAYER TO LOAD':'HOLD & SWIPE UP TO LOAD';$('v6h2').textContent=h;$('v6hint').textContent=!LIVE?'':none?'TICK A PLAYER TO LOAD':'SWIPE UP TO LOAD'}
/* 5 light boxes = the 5 rows (room profile + 4 players): ticked = that player's colour, new ones flicker on */
function v6bars(){if(!M)return;var C=v6cols(),rows=[].slice.call(document.querySelectorAll('#pls .pl[data-s]')),first=V6.lit===null,now=[],h='';
 /* 30 Nov (Karen 1:58pm): each bar keeps its own spot – bar 1 = room profile, bar 2–5 = player 1–4 by SLOT number (not row), an unticked or removed player leaves an empty bar */
 var B=['','','','',''];rows.forEach(function(r){var k=r.dataset.s,n=k==='main'?0:(+String(k).slice(1)||0);if(n<0||n>4||!TICK[k])return;var c=C[k]||C.main;now.push(k);var nw=first||V6.lit.indexOf(k)<0;B[n]='<i class="on'+(nw?' flk':'')+'" style="--g:'+c+(first?';animation-delay:'+(n*.18+.3)+'s':'')+'"></i>'});
 for(var n=0;n<5;n++)h+=B[n]||'<i></i>';
 V6.lit=now;document.querySelectorAll('.v6mc .v6bk').forEach(function(k){k.innerHTML=h})}
function v6can(from){if(V6.sent||LD)return false;if(!LIVE){v6toast('Scan the code on the TV first',from);v6shake(from);return false}
 if(v6ph().classList.contains('v6none')){v6toast('Tick at least one player first',from);v6shake(from);return false}return true}
function v6shake(el){el.animate([{transform:'translateX(0)'},{transform:'translateX(-8px)'},{transform:'translateX(8px)'},{transform:'translateX(-5px)'},{transform:'none'}],{duration:350});if(navigator.vibrate)navigator.vibrate([10,40,10])}
function v6toast(m,el){var t=$('v6toast'),ph=v6ph();t.textContent=m;var c=(el||$('v6card')).getBoundingClientRect(),pr=ph.getBoundingClientRect();t.style.left=(c.left-pr.left+c.width/2)+'px';t.style.top=Math.max(40,Math.min(pr.height-40,c.top-pr.top+c.height/2))+'px';t.classList.add('on');clearTimeout(t._t);t._t=setTimeout(function(){t.classList.remove('on')},2200)}
function v6drag(el){el.addEventListener('pointerdown',function(e){if(e.button>0)return;e.preventDefault();if(!v6can(el))return;v6open(e,el)})}
function v6open(e,from){var ov=$('v6ov'),big=$('v6big'),ph=v6ph(),r=from.getBoundingClientRect();V6.H=ph.clientHeight;ov.classList.add('on');var b=big.getBoundingClientRect();
 big.animate([{transform:'translate('+((r.left+r.width/2)-(b.left+b.width/2))+'px,'+((r.top+r.height/2)-(b.top+b.height/2))+'px) scale('+(r.width/b.width)+')'},{transform:'none'}],{duration:380,easing:'cubic-bezier(.2,1.1,.3,1)'});
 from.style.visibility='hidden';V6.from=from;V6.at=performance.now();if(navigator.vibrate)navigator.vibrate(8);V6STEP=0;if(e)v6snd([660,990],.06,.06,'triangle');
 if(e){V6.drag=true;try{ov.setPointerCapture(e.pointerId)}catch(_){}V6.y0=e.clientY;V6.dy=0;V6.t0=performance.now();big.classList.add('drag')}}
function v6prog(p){p=Math.max(0,Math.min(1,p));if(V6.drag){var st=Math.min(5,Math.floor(p*5+.0001));if(st>V6STEP){if(st>=5)v6snd([1047,1319,1568],.04,.05,'triangle');else v6snd([V6NOTE[st-1]],0,.05,'square')}V6STEP=st}$('v6obar').style.transform='scaleX('+p+')';$('v6big').style.setProperty('--g',p);$('v6olab').textContent=p>=1?'LET GO TO SEND':'SWIPE UP TO SEND TO THE TV';$('v6ov').classList.toggle('ready',p>=1)}
function v6setb(v){var big=$('v6big'),lim=Math.max(30,big.offsetTop-140),t=v<0?-lim*(1-Math.exp(v/lim)):v;big.style.transform='translateY('+t+'px) rotate('+Math.max(-3,Math.min(3,t/50))+'deg)'}
function v6up(e){if(!V6.drag)return;V6.drag=false;$('v6big').classList.remove('drag');var dy=V6.dy,v=-dy/Math.max(1,performance.now()-V6.t0);
 if(dy<-V6.H*.22||(v>.6&&dy<-40))v6send();else{var quick=performance.now()-(V6.at||0)<300&&Math.abs(dy)<8;v6close();if(quick)v6toast('Hold the card and swipe up')}}
function v6close(){var ov=$('v6ov'),big=$('v6big'),f=V6.from;if(!ov.classList.contains('on'))return;if(!V6.sent)v6sweep(520,330,.16,'triangle',.1);V6STEP=0;ov.classList.remove('moving');v6prog(0);
 if(f){var cur=big.style.transform||'none';big.style.transform='';var b0=big.getBoundingClientRect(),r=f.getBoundingClientRect();big.animate([{transform:cur,opacity:1},{transform:'translate('+((r.left+r.width/2)-(b0.left+b0.width/2))+'px,'+((r.top+r.height/2)-(b0.top+b0.height/2))+'px) scale('+(r.width/b0.width)+')',opacity:.25}],{duration:280,easing:'cubic-bezier(.4,0,.6,1)'})}
 ov.classList.remove('on');setTimeout(function(){big.style.transform='';if(f)f.style.visibility=''},270)}
/* send = the old Load button's own code (ticked profiles → the TV, then the PS4's progress fills the badges) */
function v6send(){var ov=$('v6ov'),big=$('v6big'),ph=v6ph();V6.sent=true;v6save();v6sweep(300,1800,.28,'square',.07);if(navigator.vibrate)navigator.vibrate([12,40,20]);
 if(!ov.classList.contains('on'))v6open(null,$('v6card'));
 big.classList.remove('drag');big.style.transition='transform .5s cubic-bezier(.5,0,.75,0),opacity .5s';big.style.transform='translateY(-'+(V6.H*1.1)+'px) scale(.35)';big.style.opacity='0';ov.classList.add('going');
 setTimeout(function(){$('v6flash').animate([{opacity:0},{opacity:1},{opacity:0}],{duration:700});ov.classList.remove('on','going','ready','moving');big.style.transition='';big.style.transform='';big.style.opacity='';v6prog(0);
  if(V6.from)V6.from.style.visibility='';ph.classList.add('v6sent');document.querySelectorAll('#pls .pl.off [data-p]').forEach(function(e){e.textContent='Skipped'});
  $('s-in').scrollTo({top:0,behavior:'smooth'});v6confetti();v6snd([523,659,784,1047],.08,.09);var tv=$('v6tvp');tv.classList.add('on');setTimeout(function(){tv.classList.remove('on')},3600);
  $('ldb').disabled=false;$('ldb').onclick()},500)}
function v6unsend(){var ph=v6ph();if(!ph)return;V6.sent=false;ph.classList.remove('v6sent','v6ok');var s=$('v6slot');if(!s)return;s.querySelector('b').textContent='SAVE SENT';s.querySelector('span').textContent='Your card is in the TV. Look at the screen!';
 var d=$('v6done');d.querySelector('b').textContent='SAVE SENT';d.querySelector('span').textContent='Look at the TV – your saves are loading';document.querySelectorAll('#pls [data-p]').forEach(function(e){st(e,'waiting','Waiting')});if(M)rows()}
function v6pop(id){$('shb').classList.add('on');$(id).classList.add('on')}
function v6shut(){document.querySelectorAll('.v6pop.on').forEach(function(x){x.classList.remove('on')});if(!SH)$('shb').classList.remove('on')}
function v6confetti(){if(matchMedia('(prefers-reduced-motion: reduce)').matches)return;var ph=v6ph(),c=$('v6cf'),x=c.getContext('2d'),W=c.width=ph.clientWidth*2,Hh=c.height=ph.clientHeight*2,
 cols=[getComputedStyle(document.documentElement).getPropertyValue('--ac').trim()||'#E8436A','#E8436A','#cfd2d8','#2fb6a0','#7b5cd6','#d94a3a','#46c25a','#e9c86f','#ffffff'],P=[];
 for(var i=0;i<190;i++)P.push({x:Math.random()*W,y:-20-Math.random()*Hh*.8,vx:(Math.random()-.5)*4,vy:9+Math.random()*7,s:7+Math.random()*9|0,c:cols[i%cols.length],r:Math.random()*6,vr:(Math.random()-.5)*.25,sw:Math.random()*6,sp:.04+Math.random()*.05,sq:Math.random()<.45});
 var t0=performance.now();(function f(t){var k=(t-t0)/1000;x.clearRect(0,0,W,Hh);P.forEach(function(p){p.vy=Math.min(p.vy+.18,17);p.sw+=p.sp;p.x+=p.vx+Math.sin(p.sw)*1.6;p.y+=p.vy;p.r+=p.vr;x.save();x.globalAlpha=Math.max(0,1-Math.max(0,k-2.6)/.8);x.translate(p.x,p.y);x.rotate(p.r);x.scale(1,Math.abs(Math.cos(p.sw*1.7))*.8+.2);x.fillStyle=p.c;if(p.sq)x.fillRect(-p.s/2,-p.s/2,p.s,p.s);else x.fillRect(-p.s/2,-p.s/4,p.s,p.s/2);x.restore()});if(k<3.4)requestAnimationFrame(f);else x.clearRect(0,0,W,Hh)})(t0)}
/* little sounds (the iPhone silent switch mutes them) */
/* 30 Nov (Karen: no sounds on iPhone): Safari only plays WebAudio from a context created/resumed INSIDE a tap – our sounds come from a timer or after the swipe, so unlock on the first touch anywhere (create + resume + one silent blip), resume again if iOS suspended it, and a bit louder (.05 -> .12). Silent switch still mutes, as Karen asked owner to decide. */
var V6AC=null;function v6unlock(){try{V6AC=V6AC||new (window.AudioContext||window.webkitAudioContext)();if(V6AC.state!=='running')V6AC.resume();var b=V6AC.createBuffer(1,1,22050),s=V6AC.createBufferSource();s.buffer=b;s.connect(V6AC.destination);s.start(0)}catch(e){}}['pointerdown','touchend','click'].forEach(function(ev){document.addEventListener(ev,v6unlock,{capture:true,passive:true})});
/* 30 Nov 3:03pm (owner: "no sounds when holding or swiping up … digital cute or arcady"): chiptune set – pick-up boop-bip, a
   power-up note per fifth of the swipe, sparkle when ready, a zip on send, a soft bwoop when let go too early */
function v6sweep(f0,f1,d,ty,vol){try{V6AC=V6AC||new (window.AudioContext||window.webkitAudioContext)();if(V6AC.state!=='running')V6AC.resume();var t=V6AC.currentTime,o=V6AC.createOscillator(),g=V6AC.createGain();o.type=ty||'square';o.frequency.setValueAtTime(f0,t);o.frequency.exponentialRampToValueAtTime(f1,t+d);g.gain.setValueAtTime(.0001,t);g.gain.exponentialRampToValueAtTime(vol||.08,t+.015);g.gain.exponentialRampToValueAtTime(.0001,t+d);o.connect(g);g.connect(V6AC.destination);o.start(t);o.stop(t+d+.02)}catch(e){}}
var V6STEP=0,V6NOTE=[523,587,659,784,880];
function v6snd(fs,gap,d,ty){try{V6AC=V6AC||new (window.AudioContext||window.webkitAudioContext)();if(V6AC.state!=='running')V6AC.resume()}catch(e){}fs.forEach(function(f,i){try{var t=V6AC.currentTime+i*(gap||0),o=V6AC.createOscillator(),g=V6AC.createGain();o.type=ty||'square';o.frequency.value=f;g.gain.setValueAtTime(.0001,t);g.gain.exponentialRampToValueAtTime(.12,t+.01);g.gain.exponentialRampToValueAtTime(.0001,t+(d||.07));o.connect(g);g.connect(V6AC.destination);o.start(t);o.stop(t+(d||.07)+.02)}catch(e){}})}
/* eyes: a new mood every 1–3 s */
function v6eyes(){var MO=['b','b','l','r','u','d','wl','wr','sq','wd','hap','x','lr','b'];if(matchMedia('(prefers-reduced-motion: reduce)').matches)return;
 (function step(){if($('v6ov').classList.contains('on')||document.hidden){setTimeout(step,900);return}var m=MO[Math.random()*MO.length|0],hold=m==='b'?140:m==='lr'?900:m==='hap'||m==='wd'?1100:700+Math.random()*700,eyes=document.querySelectorAll('.v6stage .v6mc .ey,.v6dk .v6mc .ey');
  eyes.forEach(function(e){e.className='ey '+m});setTimeout(function(){eyes.forEach(function(e){e.className='ey'});if(m!=='b'&&Math.random()<.35)setTimeout(function(){eyes.forEach(function(e){e.className='ey b'});setTimeout(function(){eyes.forEach(function(e){e.className='ey'})},130)},200)},hold);
  setTimeout(step,hold+900+Math.random()*1800)})()}
/* 27 Nov (Karen 2:42am + v5: "every sheet closes by pulling it down"): the player sheet closes when pulled down from its top */
(function(){var p=$('psh');if(!p)return;var y0=null;p.addEventListener('touchstart',function(e){if(p.scrollTop>0){y0=null;return}y0=e.touches[0].clientY},{passive:true});
 p.addEventListener('touchmove',function(e){if(y0===null)return;var d=e.touches[0].clientY-y0;if(d>0)p.style.transform='translateY('+d+'px)'},{passive:true});
 p.addEventListener('touchend',function(e){if(y0===null)return;var d=e.changedTouches[0].clientY-y0;y0=null;p.style.transform='';if(d>90)closeSheet()})})();

/* 29 Nov 11:15pm (owner: "aliff may have 1 theme and karen may have another … theme selection when they create or edit their profile"):
   each player picks their PS4 theme in the Edit / Add player box. The list comes from the engine (/m/themes?room=…, the theme
   catalog); '' = the room's default member theme, 'none' = the plain room colour. Saved straight away for an existing player; for a
   new player it's sent once the player has been added. The PS4 puts it on that player's profile at the next Load. */
V6.themes=[];V6.thSel=null;V6.thNew=null;
function v6thKey(p){var k=(p&&p.theme)||'';if(!k){var d=V6.themes.filter(function(t){return t.def})[0];k=d?d.key:'none'}return k}
function v6thName(p){if(!V6.themes.length)return '';var k=v6thKey(p),t=V6.themes.filter(function(x){return x.key===k})[0];return t?'<small class="v6tn">PS4 theme: '+esc(t.name)+'</small>':''}
function v6thPaint(){var w=$('v6thw');if(!w)return;var on=V6.themes.length&&SH&&SH!=='crew'&&SH!=='join';w.hidden=!on;if(!on)return;
 $('v6th').innerHTML=V6.themes.map(function(t){return '<button type="button" data-th="'+esc(t.key)+'" role="radio" aria-checked="'+(t.key===V6.thSel)+'" class="'+(t.key===V6.thSel?'on':'')+'">'+esc(t.name)+(t.def?'<small>room default</small>':'')+'</button>'}).join('')}
openSheet=(function(o){return function(mode){o(mode);var p=M&&mode!=='new'?M.players.filter(function(x){return x.slot===mode})[0]:null;V6.thSel=mode==='new'?v6thKey(null):v6thKey(p);V6.thNew=mode==='new'?'':null;v6thPaint()}})(openSheet);
show=(function(o){return function(r,stay){var before=M?M.players.map(function(p){return p.slot}):null;o(r,stay);
 if(V6.thNew!==null&&before&&M&&V6.thSel){var nw=M.players.filter(function(p){return before.indexOf(p.slot)<0})[0];if(nw){var k=V6.thSel,d=V6.themes.filter(function(t){return t.def})[0];V6.thNew=null;if(!(d&&d.key===k))api({act:'player',slot:nw.slot,theme:k}).then(function(r2){if(r2.ok)o(r2,1)})}}}})(show);
