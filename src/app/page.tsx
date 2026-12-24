import Link from "next/link";
import { auth } from "@/lib/auth";
import { LogoutButton } from "@/components/LogoutButton";

export default async function HomePage() {
  const session = await auth();

  return (
    <main style={{ maxWidth: 640, margin: "4rem auto", padding: "0 1rem" }}>
      <h1>Twiggy Genie</h1>
      {session?.user ? (
        <div style={{ display: "grid", gap: "0.75rem", justifyItems: "start" }}>
          <p style={{ margin: 0 }}>Signed in as {session.user.email}</p>
          <nav style={{ display: "flex", gap: "1rem", alignItems: "center" }}>
            <Link href="/chat">Chat with Genie</Link>
            <Link href="/profile">Profile</Link>
            <LogoutButton />
          </nav>
        </div>
      ) : (
        <nav style={{ display: "flex", gap: "1rem" }}>
          <Link href="/login">Log in</Link>
          <Link href="/signup">Sign up</Link>
        </nav>
      )}
    </main>
  );
}
