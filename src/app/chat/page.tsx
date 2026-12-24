import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { GenieChat } from "@/components/GenieChat";
import { getProfileByUserId } from "@/lib/profile";

export default async function ChatPage() {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) {
    redirect("/login");
  }

  const profile = await getProfileByUserId(userId);
  if (!profile) {
    return (
      <main style={{ maxWidth: 560, margin: "4rem auto", padding: "0 1rem" }}>
        <h1>Genie</h1>
        <p>Complete your profile before chatting with Genie.</p>
        <Link href="/profile">Go to profile</Link>
      </main>
    );
  }

  return (
    <GenieChat
      city={profile.city}
      diet={profile.diet}
      allergens={profile.allergens}
      budgetRs={profile.budget_rs}
    />
  );
}
