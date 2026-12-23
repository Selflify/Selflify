"use client";

import { useMemo } from "react";
import { Combobox, createListCollection, Portal, Select } from "@chakra-ui/react";
import { ChevronDown } from "lucide-react";

const menu = {
  bg: "canvas.800",
  color: "whiteAlpha.950",
  borderWidth: "1px",
  borderColor: "whiteAlpha.200",
  boxShadow: "panel",
  rounded: "md",
  p: "1",
  gap: "0.5",
} as const;

const option = {
  cursor: "pointer",
  px: "2",
  minH: "9",
  rounded: "sm",
  _checked: { bg: "action.900", color: "action.100" },
  _highlighted: { bg: "canvas.700" },
} as const;

const arrow = {
  color: "whiteAlpha.700",
  transition: "transform 150ms ease",
  _open: { transform: "rotate(180deg)" },
} as const;

type FormSelectProps<T extends string> = {
  id: string;
  name?: string;
  options: { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
  size?: "sm" | "md";
};

export function FormSelect<T extends string>({
  id,
  name,
  options,
  value,
  onChange,
  size = "md",
}: FormSelectProps<T>) {
  const collection = useMemo(() => createListCollection({ items: options }), [options]);
  return (
    <Select.Root
      ids={{ trigger: id, label: `${id}-label` }}
      collection={collection}
      value={[value]}
      onValueChange={({ items }) => {
        if (items.length) onChange(items[0].value);
      }}
      size={size}
      lazyMount
      unmountOnExit
    >
      {name && <input type="hidden" name={name} value={value} />}
      <Select.Control>
        <Select.Trigger ps="3" pe="10" cursor="pointer" _expanded={{ borderColor: "action.400" }}>
          <Select.ValueText maxW="full" lineClamp={2} />
        </Select.Trigger>
        <Select.IndicatorGroup px="3">
          <Select.Indicator {...arrow}>
            <ChevronDown size={16} />
          </Select.Indicator>
        </Select.IndicatorGroup>
      </Select.Control>
      <Portal>
        <Select.Positioner>
          <Select.Content {...menu}>
            {collection.items.map((item) => (
              <Select.Item key={item.value} item={item} {...option}>
                <Select.ItemText>{item.label}</Select.ItemText>
                <Select.ItemIndicator />
              </Select.Item>
            ))}
          </Select.Content>
        </Select.Positioner>
      </Portal>
    </Select.Root>
  );
}

type FormComboboxProps = {
  id: string;
  suggestions: string[];
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  maxLength: number;
};

export function FormCombobox({
  id,
  suggestions,
  value,
  onChange,
  placeholder,
  maxLength,
}: FormComboboxProps) {
  const collection = useMemo(() => createListCollection({ items: suggestions }), [suggestions]);
  return (
    <Combobox.Root
      ids={{ input: id, label: `${id}-label` }}
      collection={collection}
      inputValue={value}
      onInputValueChange={({ inputValue }) => onChange(inputValue)}
      value={suggestions.includes(value) ? [value] : []}
      positioning={{ sameWidth: true }}
      allowCustomValue
      openOnClick
      required
      lazyMount
      unmountOnExit
    >
      <Combobox.Control>
        <Combobox.Input
          bg="transparent"
          ps="3"
          pe="10"
          maxLength={maxLength}
          placeholder={placeholder}
          _placeholder={{ color: "muted" }}
        />
        <Combobox.IndicatorGroup px="0">
          <Combobox.Trigger {...arrow} boxSize="10" cursor="pointer" aria-label="Show suggestions">
            <ChevronDown size={16} />
          </Combobox.Trigger>
        </Combobox.IndicatorGroup>
      </Combobox.Control>
      <Portal>
        <Combobox.Positioner>
          <Combobox.Content {...menu}>
            {collection.items.map((item) => (
              <Combobox.Item key={item} item={item} {...option}>
                <Combobox.ItemText>{item}</Combobox.ItemText>
                <Combobox.ItemIndicator />
              </Combobox.Item>
            ))}
          </Combobox.Content>
        </Combobox.Positioner>
      </Portal>
    </Combobox.Root>
  );
}
