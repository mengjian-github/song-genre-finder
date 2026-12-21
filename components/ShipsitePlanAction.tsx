"use client";

// The provider returns to the site's own pricing page. A yearly plan may
// now be hidden behind the default monthly switch. Reveal its existing
// terms and button only. A return query is neither an order nor a price.
import { useEffect, useRef, useState, type ReactNode } from "react";

const hints: Record<string, string> = {
  en: "To try again, review this plan and its price.",
  zh: "如需重试，请先确认这个套餐和价格。",
  ja: "再試行する前に、このプランと料金をご確認ください。",
  ko: "다시 시도하려면 이 요금제와 가격을 확인하세요.",
  es: "Antes de volver a intentarlo, revisa este plan y su precio.",
  pt: "Confira este plano e o preço antes de tentar novamente.",
  fr: "Vérifiez cette offre et son prix avant de réessayer.",
  de: "Prüfe diesen Tarif und den Preis vor einem erneuten Versuch.",
  it: "Prima di riprovare, controlla questo piano e il prezzo.",
  nl: "Controleer dit abonnement en de prijs voordat je het opnieuw probeert.",
  ru: "Перед повторной попыткой проверьте тариф и цену.",
  pl: "Przed kolejną próbą sprawdź ten plan i jego cenę.",
  tr: "Tekrar denemeden önce bu planı ve fiyatı kontrol edin.",
  id: "Periksa paket dan harganya sebelum mencoba lagi.",
  vi: "Kiểm tra gói này và giá trước khi thử lại.",
  th: "ตรวจสอบแพ็กเกจและราคาก่อนลองอีกครั้ง",
  ar: "راجع هذه الباقة وسعرها قبل إعادة المحاولة.",
  hi: "दोबारा कोशिश करने से पहले यह प्लान और इसकी कीमत जाँच लें।",
};

const tag = /^[a-z0-9][a-z0-9_.-]{0,39}$/i;

function matches(link: HTMLAnchorElement, plan: string, offer: string | null): boolean {
  if (link.closest("[hidden],[inert],[aria-hidden=true],[disabled],[aria-disabled=true]")) return false;
  let url: URL;
  try { url = new URL(link.href); } catch { return false; }
  const q = url.searchParams;
  if (url.origin !== location.origin || !/^\/api\/pay\/checkout\/?$/.test(url.pathname)
    || q.getAll("plan").length !== 1 || q.get("plan") !== plan || q.getAll("offer").length > 1) return false;
  if ([link.dataset.product, ...q.getAll("product")].some((id) => id !== undefined && id !== plan)) return false;
  const ids = [q.get("offer"), link.dataset.offer, link.dataset.shipsiteOffer].filter((id) => id != null);
  // Without an offer on the return we can only restore the ordinary plan.
  return (offer === null || ids.length > 0) && ids.every((id) => id === (offer ?? plan));
}

export function ShipsitePlanAction({ children }: { children: ReactNode }) {
  const action = useRef<HTMLDivElement>(null);
  const [hint, setHint] = useState("");
  useEffect(() => {
    const q = new URLSearchParams(location.search);
    if (q.getAll("checkout").length !== 1 || !["canceled", "failed"].includes(q.get("checkout") ?? "")) return;
    const plan = q.get("plan"), offer = q.get("offer");
    if (!plan || !tag.test(plan) || q.getAll("plan").length !== 1 || q.getAll("offer").length > 1 || (offer !== null && !tag.test(offer))) return;
    const box = action.current;
    const wrap = box?.closest(".ss-plans-wrap");
    if (!box || !wrap || document.querySelector("[data-shipsite-checkout-retry]")) return;
    const links = Array.from(document.querySelectorAll<HTMLAnchorElement>(".ss-plan-action a[href]"))
      .filter((link) => matches(link, plan, offer));
    if (links.length !== 1 || !box.contains(links[0])) return;
    const period = box.closest<HTMLElement>(".ss-plan")?.dataset.billing;
    const switcher = wrap.querySelector(".ss-plan-periods");
    if (period && switcher) {
      const radios = Array.from(switcher.querySelectorAll<HTMLInputElement>('input[type="radio"][name="ss-billing"]'));
      const target = radios.find((radio) => radio.value === period);
      // Never override a visitor who already picked another period while the page hydrated.
      if (!target || target.matches(":disabled") || radios.some((radio) => radio.checked && !radio.defaultChecked && radio !== target)) return;
      if (document.querySelectorAll(".ss-plan-periods").length > 1) return;
      target.checked = true;
    }
    const lang = document.documentElement.lang.toLowerCase().split("-")[0] ?? "";
    if (Object.hasOwn(hints, lang)) setHint(hints[lang]);
  }, []);
  return <div className="ss-plan-action" ref={action}>
    {hint ? <p data-shipsite-checkout-retry="" role="status" className="ss-plan-terms">{hint}</p> : null}
    {children}
  </div>;
}
