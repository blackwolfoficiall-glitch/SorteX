import React, { createContext, useContext, useId, useMemo, useState, type ReactNode } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useColorScheme,
  View,
  type TextInputProps,
} from "react-native";
import { useIsFocused } from "@react-navigation/native";
import { StatusBar } from "expo-status-bar";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Defs, LinearGradient, Polyline, Rect, Stop } from "react-native-svg";

import {
  premiumGradientStops,
  premiumPalettes,
  premiumShadowTokens,
  premiumShapeTokens,
  premiumTextTokens,
} from "../../../../packages/design-tokens/src/premium";

export function usePremiumTheme() {
  return premiumPalettes[useColorScheme() === "dark" ? "dark" : "light"];
}

export const premiumTypography = StyleSheet.create(premiumTextTokens);
export const premiumShadow = premiumShadowTokens;
// Interactive boundaries have 3:1 contrast against both page and panel.
const controlBorder = (dark: boolean) => dark ? "#796A94" : "#8E7CA8";

const organizerDock = createContext<{ height: number; reportHeight: (height: number) => void } | null>(null);
export function PremiumDockProvider({ children }: { children: ReactNode }) {
  const [measured, reportHeight] = useState(0);
  const { bottom } = useSafeAreaInsets();
  const height = measured || 71 + Math.max(6, bottom);
  const value = useMemo(() => ({ height, reportHeight }), [height]);
  return <organizerDock.Provider value={value}>{children}</organizerDock.Provider>;
}
export function usePremiumDock() {
  return useContext(organizerDock);
}

export function PremiumBackButton({ onPress }: { onPress: () => void }) {
  return <Pressable accessibilityRole="button" accessibilityLabel="Voltar"
    onPress={onPress} style={({ pressed }) => [styles.backButton, { backgroundColor: pressed ? "#332450" : "#14102AE8" }]}>
    <Svg width={20} height={20} viewBox="0 0 24 24" accessible={false}>
      <Polyline points="15,4 7,12 15,20" stroke="#FFFFFF" strokeWidth={2.5}
        fill="none" strokeLinecap="round" strokeLinejoin="round" />
    </Svg>
  </Pressable>;
}

export function PremiumGradient({
  from = premiumGradientStops.from,
  to = premiumGradientStops.to,
}: {
  from?: string;
  to?: string;
}) {
  const id = "gradient-" + useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const [size, setSize] = useState({ width: 0, height: 0 });
  return (
    <View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={StyleSheet.absoluteFill}
      onLayout={({ nativeEvent: { layout: { width, height } } }) => {
        setSize((previous) => previous.width === width && previous.height === height ? previous : { width, height });
      }}
    >
      {size.width > 0 && size.height > 0 && <Svg width={size.width} height={size.height} viewBox={`0 0 ${size.width} ${size.height}`}>
        <Defs>
          <LinearGradient id={id} x1="0%" x2="100%" y1="10%" y2="100%">
            <Stop offset="0" stopColor={from} />
            <Stop offset="1" stopColor={to} />
          </LinearGradient>
        </Defs>
        <Rect width={size.width} height={size.height} fill={`url(#${id})`} />
      </Svg>}
    </View>
  );
}

export function PremiumPage({
  children,
  title,
  bottom = false,
  top = true,
  avoidKeyboard = false,
}: {
  children: ReactNode;
  title?: string;
  bottom?: boolean;
  top?: boolean;
  avoidKeyboard?: boolean;
}) {
  const t = usePremiumTheme();
  const focused = useIsFocused();
  const dock = usePremiumDock();
  const body = (
    <ScrollView
      contentContainerStyle={[styles.content, !top && styles.stackContent, dock && { paddingBottom: dock.height + 16 }]}
      scrollIndicatorInsets={dock ? { bottom: dock.height } : undefined}
      keyboardShouldPersistTaps="handled">
      {title && (
        <Text accessibilityRole="header" style={[premiumTypography.title, { color: t.text }]}>
          {title}
        </Text>
      )}
      {children}
    </ScrollView>
  );
  return (
    <SafeAreaView
      edges={[
        "left",
        "right",
        ...(top ? ["top" as const] : []),
        ...(bottom && !dock ? ["bottom" as const] : []),
      ]}
      style={{ flex: 1, backgroundColor: t.bg }}
    >
      {focused && <StatusBar style={t.dark ? "light" : "dark"} />}
      <View pointerEvents="none" style={[styles.glow, { backgroundColor: t.tint }]} />
      {avoidKeyboard ? (
        <KeyboardAvoidingView
          style={{ flex: 1 }}
          behavior={Platform.OS === "ios" ? "padding" : undefined}
        >
          {body}
        </KeyboardAvoidingView>
      ) : (
        body
      )}
    </SafeAreaView>
  );
}

export function PremiumButton({
  title,
  onPress,
  filled = false,
  disabled = false,
  busy = false,
  testID,
}: {
  title: string;
  onPress: () => void;
  filled?: boolean;
  disabled?: boolean;
  busy?: boolean;
  testID?: string;
}) {
  const t = usePremiumTheme();
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityState={{ disabled: disabled || busy, busy }}
      disabled={disabled || busy}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        { backgroundColor: filled ? t.purple : t.surface, borderColor: filled ? t.purple : controlBorder(t.dark) },
        (pressed || disabled || busy) && { opacity: 0.65 },
      ]}
    >
      {filled && <PremiumGradient />}
      {busy ? (
        <ActivityIndicator color={filled ? t.white : t.accent} />
      ) : (
        <Text
          style={[
            premiumTypography.label,
            { textAlign: "center", color: filled ? t.white : t.text },
          ]}
        >
          {title}
        </Text>
      )}
    </Pressable>
  );
}

export function PremiumPanel({ children, title }: { children: ReactNode; title?: string }) {
  const t = usePremiumTheme();
  return (
    <View style={[styles.panel, { backgroundColor: t.surface, borderColor: t.line }]}>
      {title && (
        <Text accessibilityRole="header" style={[premiumTypography.section, { color: t.text }]}>
          {title}
        </Text>
      )}
      {children}
    </View>
  );
}

export function PremiumMessage({
  message,
  error = false,
  success = false,
}: {
  message: string;
  error?: boolean;
  success?: boolean;
}) {
  const t = usePremiumTheme();
  return (
    <Text
      accessibilityRole={error ? "alert" : "text"}
      accessibilityLiveRegion="polite"
      style={[premiumTypography.body, { color: error ? t.error : success ? t.success : t.muted }]}
    >
      {message}
    </Text>
  );
}

export function PremiumField({ label, ...props }: TextInputProps & { label: string }) {
  const t = usePremiumTheme();
  return (
    <View style={{ gap: 6 }}>
      <Text style={[premiumTypography.label, { color: t.text }]}>{label}</Text>
      <TextInput
        autoCapitalize="none"
        accessibilityLabel={label}
        placeholderTextColor={t.muted}
        {...props}
        style={[
          styles.field,
          { color: t.text, backgroundColor: t.bg, borderColor: controlBorder(t.dark) },
          props.multiline && styles.multiline,
          props.editable === false && { opacity: 0.65 },
          props.style,
        ]}
      />
    </View>
  );
}

export function PremiumChoice({
  label,
  onPress,
  selected,
}: {
  label: string;
  onPress: () => void;
  selected: boolean;
}) {
  const t = usePremiumTheme();
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={label}
      accessibilityState={{ checked: selected }}
      onPress={onPress}
      style={[
        styles.choice,
        {
          backgroundColor: selected ? t.tint : t.surface,
          borderColor: selected ? t.accent : controlBorder(t.dark),
        },
      ]}
    >
      <Text style={[premiumTypography.label, { color: selected ? t.accent : t.text }]}>
        {label}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  content: {
    gap: 14,
    padding: 16,
    paddingBottom: 24,
    maxWidth: 720,
    width: "100%",
    alignSelf: "center",
  },
  stackContent: { paddingTop: 22 },
  backButton: { width: 44, height: 44, borderRadius: 14, alignItems: "center", justifyContent: "center" },
  glow: {
    position: "absolute",
    left: -36,
    top: -50,
    width: 275,
    height: 240,
    borderRadius: 140,
    opacity: 0.42,
  },
  button: {
    minHeight: premiumShapeTokens.actionHeight,
    justifyContent: "center",
    alignItems: "center",
    padding: 10,
    overflow: "hidden",
    borderRadius: premiumShapeTokens.buttonRadius,
    borderWidth: 1,
  },
  panel: { borderRadius: premiumShapeTokens.panelRadius, borderWidth: 1, gap: 14, padding: 16 },
  field: { borderRadius: 14, borderWidth: 1, minHeight: 48, padding: 12, fontSize: 16 },
  multiline: { minHeight: 78, textAlignVertical: "top" },
  choice: {
    minHeight: 48,
    justifyContent: "center",
    borderRadius: 13,
    borderWidth: 1,
    padding: 12,
  },
});
