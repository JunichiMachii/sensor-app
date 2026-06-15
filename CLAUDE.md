# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

@AGENTS.md

## Commands

```bash
npm start          # Expo dev server (press a/i/w to open Android/iOS/web)
npm run android    # Launch on Android emulator/device
npm run ios        # Launch on iOS simulator
npm run web        # Launch in browser
npm run lint       # Run ESLint via expo lint
```

No test runner is configured yet.

## Architecture

**Expo SDK 56** app using **expo-router** for file-based routing. Source lives in `src/`, not the project root `app/`.

### Directory layout

- `src/app/` — Expo Router screens and layouts (route files)
- `src/components/` — Shared UI components
- `src/hooks/` — Custom hooks
- `src/constants/theme.ts` — Design tokens: `Colors`, `Fonts`, `Spacing`, `BottomTabInset`, `MaxContentWidth`
- `assets/` — Images, tab icons (referenced via `@/assets/`)

### Path aliases (`tsconfig.json`)

| Alias | Resolves to |
|-------|------------|
| `@/*` | `./src/*` |
| `@/assets/*` | `./assets/*` |

### Platform variants

Metro picks up `.web.tsx` / `.web.ts` files automatically. Several components have platform-specific implementations:

- `src/components/app-tabs.tsx` (native) / `app-tabs.web.tsx` (web) — tab navigation
- `src/components/animated-icon.tsx` / `animated-icon.web.tsx`
- `src/hooks/use-color-scheme.ts` / `use-color-scheme.web.ts`

Native tabs use `NativeTabs` from `expo-router/unstable-native-tabs`. Web tabs use `Tabs`/`TabList`/`TabTrigger` from `expo-router/ui`.

### Key patterns

- **Theming**: `useTheme()` returns `Colors[scheme]`; components accept `themeColor` prop keyed to `ThemeColor`. Dark/light mode supported everywhere.
- **Animation**: `react-native-reanimated` v4 + `useSharedValue` / `useAnimatedStyle`. Graph/sensor updates use `runOnJS` to bridge worklet→JS.
- **Sensors**: `expo-sensors` `DeviceMotion` for pitch/roll (radians → degrees, low-pass filter, ~60 Hz). See `src/app/App.tsx` for reference implementation.
- **React Compiler** and **typedRoutes** are enabled in `app.json` experiments.

### Notable file

`src/app/App.tsx` — standalone DeviceMotion demo (Gセンサー bowl + SVG timeline graph). Not yet wired into the router; intended as the main sensor feature screen.
