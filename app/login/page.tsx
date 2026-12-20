import { cookies, headers } from "next/headers";
import { accountLanding } from "../../lib/navdashRequest";
import { SESSION_COOKIE, sessionRole } from "../../lib/navdashSession";

export const metadata = { title: "Sign in | NavDash" };

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const error = (await searchParams).error;
  const role = await sessionRole((await cookies()).get(SESSION_COOKIE)?.value);
  const inputClass = "w-full border border-[color:var(--nd-border)] bg-[var(--nd-control-bg)] px-3 py-2 text-[color:var(--nd-control-text)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-400";
  const buttonClass = "border border-[#c9a227] bg-[#c9a227] px-4 py-2 font-semibold text-[#14120b] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-amber-400";

  return (
    <main className="grid min-h-screen place-items-center bg-[var(--nd-bg)] px-5 py-12 text-[color:var(--nd-text)]">
      <section className="w-full max-w-sm border border-[color:var(--nd-border)] bg-[var(--nd-panel)] p-7">
        <h1 className="mb-6 text-2xl font-semibold">NavDash sign-in</h1>
        {role ? (
          <div className="grid gap-4">
            <p>Signed in as {role === "bridge" ? "Bridge" : "ECR"}.</p>
            <a className="text-[color:var(--nd-gold)] underline" href={accountLanding(role, (await headers()).get("host"))}>Continue to NavDash</a>
            <form action="/api/session" method="post">
              <button className={buttonClass} type="submit" name="action" value="logout">Sign out</button>
            </form>
          </div>
        ) : (
          <form action="/api/session" method="post" className="grid gap-4">
            {error === "credentials" && <p role="alert" className="font-medium text-[color:var(--nd-text)]">Check the account and password.</p>}
            {error === "unavailable" && <p role="alert" className="font-medium text-[color:var(--nd-text)]">Sign-in is temporarily unavailable.</p>}
            <label className="grid gap-2 text-sm font-medium">
              Account
              <select name="account" autoComplete="username" className={inputClass} required defaultValue="">
                <option value="" disabled>Select an account</option>
                <option value="bridge">Bridge</option>
                <option value="ecr">ECR</option>
                <option value="crew">Crew</option>
              </select>
            </label>
            <label className="grid gap-2 text-sm font-medium">
              Password
              <input name="password" type="password" autoComplete="current-password" maxLength={256} required className={inputClass} />
            </label>
            <button className={buttonClass} type="submit">Sign in</button>
          </form>
        )}
      </section>
    </main>
  );
}
