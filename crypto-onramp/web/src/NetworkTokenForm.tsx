import { Button, Stack, TextField, Typography } from "@mui/material";
import { getTheme } from "./theme";

export function NetworkTokenForm({ darkMode, busy, onSubmit }: {
  darkMode: boolean;
  busy: boolean;
  onSubmit: (details: FormData) => Promise<void>;
}) {
  const { colors, inputSx, accentButtonSx } = getTheme(darkMode);
  return (
    <Stack component="form" spacing={2} autoComplete="off" onSubmit={(event) => {
      event.preventDefault();
      if (!busy) void onSubmit(new FormData(event.currentTarget));
    }}>
      <Typography sx={{ color: colors.textSecondary }}>
        Use test Visa or Mastercard network token details only.
      </Typography>
      <TextField label="Network token number" name="number" type="password" required sx={inputSx}
        slotProps={{ htmlInput: { inputMode: "numeric", pattern: "[0-9]{12,19}" } }} />
      <TextField label="Token expiry" name="token_expiry" type="month" required sx={inputSx}
        slotProps={{ inputLabel: { shrink: true } }} />
      <TextField label="Underlying card last four" name="last4" required sx={inputSx}
        slotProps={{ htmlInput: { inputMode: "numeric", pattern: "[0-9]{4}", maxLength: 4 } }} />
      <TextField label="Underlying card expiry" name="card_expiry" type="month" required sx={inputSx}
        slotProps={{ inputLabel: { shrink: true } }} />
      <Typography sx={{ color: colors.textPrimary }}>Billing details</Typography>
      {[
        ["name", "Name on card"], ["line1", "Street address"], ["city", "City"],
        ["state", "State or province"], ["postal_code", "Postal code"],
        ["country", "Country (two-letter code)"],
      ].map(([name, label]) => (
        <TextField key={name} name={name} label={label} required sx={inputSx}
          defaultValue={name === "country" ? "US" : undefined} />
      ))}
      <Button type="submit" variant="contained" disabled={busy} sx={accentButtonSx}>
        Use network token
      </Button>
    </Stack>
  );
}
