import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { getProfileByUserId } from "@/lib/profile";
import { ProfileForm } from "@/components/ProfileForm";

export default async function ProfilePage() {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) {
    redirect("/login");
  }

  const profile = await getProfileByUserId(userId);
  return <ProfileForm initialProfile={profile} />;
}
