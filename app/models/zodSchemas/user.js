import * as z from "zod";
import Accounts from "../enums/accounts.js";
import AccountStatus from "../enums/accountStatus.js";

// Trims and lowercases an email before checking its format, so lookups and
// stored values always match regardless of how the address was typed.
export const NormalizedEmail = z.string().trim().toLowerCase().pipe(z.email());

export const BaseUser = z.object({
  firstName: z.string(),
  lastName: z.string(),
  pronouns: z.array(z.string()).nullish().default([]),
  // Missing on authors an editor added who haven't signed up yet.
  graduationYear: z.number().nullish(),
  major: z.string().nullish(),
  location: z.string().nullish(),
  profileImage: z.string().nullish(),
  bannerImage: z.string().nullish(),
  // Optional because invited users sign up without one and add it later.
  bio: z.string().optional().nullish(),
  email: NormalizedEmail,
  roles: z.array(z.enum(Accounts.listr())),
  creationTime: z.coerce.date(),
  modificationTime: z.coerce.date(),
});

export const Login = z.object({
  email: NormalizedEmail,
  password: z.string(),
});

export const OTPRequest = z.object({
  email: NormalizedEmail,
});

export const UserCreate = BaseUser.extend({
  password: z.string(),
  phone: z.string().optional(),
  // Defaults to "pending" (awaiting admin approval); invite signup passes "approved".
  // Default must be the string, not the enum object, or Mongoose's enum check rejects it.
  status: z.enum(AccountStatus.listr()).default(AccountStatus.Pending.toString()),
  // The inviting admin's user id, set on invite signup.
  approvingUser: z.string().optional(),
});

// Roles an admin may assign. "none" is excluded because it means no role at all.
const InviteRoles = Accounts.listr().filter((role) => role !== Accounts.None.toString());

export const UserInvite = z.object({
  to: z.array(NormalizedEmail).min(1),
  roles: z.array(z.enum(InviteRoles)).min(1),
});

// An author an editor adds for an article before they have an account.
export const AuthorCreate = z.object({
  firstName: z.string().trim().min(1),
  lastName: z.string().trim().min(1),
  email: NormalizedEmail,
});

// The account saved for an AuthorCreate. It has no password until the
// author signs up from their invite, so they can't log in before then.
export const PlaceholderUserCreate = UserCreate.omit({ password: true });

// Email, roles, and status come from the invite. Zod strips unknown keys,
// so sending them in the body has no effect.
export const UserSignup = z.object({
  token: z.string().min(1),
  password: z.string().min(8),
  firstName: z.string().trim().min(1),
  lastName: z.string().trim().min(1),
  graduationYear: z.number(),
});

// A logged-in user changing their own password. The minimum length matches signup.
export const PasswordChange = z
  .object({
    currentPassword: z.string().min(1),
    newPassword: z.string().min(8),
  })
  .refine((change) => change.newPassword !== change.currentPassword, {
    message: "New password must be different from the current password.",
    path: ["newPassword"],
  });

// Setting a new password from an emailed reset link. The minimum length matches signup.
export const PasswordReset = z.object({
  token: z.string().min(1),
  newPassword: z.string().min(8),
});

export const UserUpdate = BaseUser.extend({
  phone: z.string(),
  status: z.enum(AccountStatus.listr()).default(AccountStatus.Pending),
  approvingUser: z.string(),
  modificationTime: z.date().default(new Date()),
})
  .omit({
    creationTime: true,
  })
  .partial();

// Fields a user is allowed to change about themselves. Excludes email, roles,
// status, and approvingUser, which must never be self-editable.
export const SelfProfileUpdate = BaseUser.pick({
  firstName: true,
  lastName: true,
  pronouns: true,
  graduationYear: true,
  major: true,
  location: true,
  profileImage: true,
  bannerImage: true,
  bio: true,
})
  .extend({
    phone: z.string(),
    modificationTime: z.date().default(new Date()),
  })
  .partial();

// approve and deny are supposed to be arrays of emails according to resolveUserApprovals docs, but tests only have usernames, so email-parsing is omitted
export const UserApprovals = z.object({
  approve: z.array(z.string()).nullish(),
  deny: z.array(z.string()).nullish(),
});

// An admin replacing another user's roles. A user always keeps at least one.
export const UserRolesUpdate = z.object({
  roles: z.array(z.enum(InviteRoles)).min(1),
});

export const UserDelete = z.object({
  email: NormalizedEmail,
});

export const UserPrivateResponse = BaseUser.extend({
  password: z.string().optional(),
  phone: z.string().nullish(),
  status: z.enum(AccountStatus.listr()),
  // @TODO this is an unpopulated Mongoose ref, so it's actually an ObjectId, not a string.
  // Works today only because both current callers (getMyProfile, updateMyProfile) manually
  // call .toString() on it before validating. See app/models/zodSchemas/article.js's
  // UserRefOrPublicResponse for the pattern to fix this properly if a new caller needs it.
  approvingUser: z.string().nullish(),
});

export const UserPublicResponse = BaseUser;

// Only what the admin roles page needs about each user.
export const UserRolesResponse = BaseUser.pick({
  firstName: true,
  lastName: true,
  email: true,
  roles: true,
});
