"use client";

import { useState, type FormEvent } from "react";

/**
 * The contact form: posts to the site's own Worker, which stores the message in D1 and answers.
 * The status line says whether the message was stored — never a promise of an address to come.
 */
export default function ContactForm({ submitLabel }: { submitLabel: string }) {
  const [status, setStatus] = useState("");
  const [pending, setPending] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setPending(true);
    setStatus("Sending…");
    try {
      const response = await fetch("/api/_site/contact", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: String(data.get("email") ?? ""),
          message: String(data.get("message") ?? ""),
        }),
      });
      const body = (await response.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (response.ok && body?.ok) {
        setStatus("Message stored — you will hear back by email within a few days.");
        form.reset();
      } else {
        setStatus(body?.error ? `Not stored: ${body.error}. Please try again.` : "Not stored — the form could not be submitted. Please try again.");
      }
    } catch {
      setStatus("Not stored — the connection failed. Please try again.");
    } finally {
      setPending(false);
    }
  }

  return (
    <form data-shipsite-contact onSubmit={onSubmit} className="ss-contact ss-contact-form">
      <div className="ss-field">
        <label htmlFor="contact-email">Your email</label>
        <input
          id="contact-email"
          type="email"
          name="email"
          required
          autoComplete="email"
          placeholder="you@example.com"
        />
      </div>
      <div className="ss-field">
        <label htmlFor="contact-message">Message</label>
        <textarea
          id="contact-message"
          name="message"
          rows={6}
          required
          placeholder="What you need, with enough detail to act on it"
        />
      </div>
      <button type="submit" className="ss-primary" disabled={pending} aria-busy={pending}>
        {submitLabel}
      </button>
      <p data-shipsite-status role="status" aria-live="polite" className="ss-contact-status">
        {status}
      </p>
    </form>
  );
}
