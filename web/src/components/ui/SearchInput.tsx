import { SearchField } from "@heroui/react/search-field";
import { Search, X } from "lucide-react";

interface SearchInputProps {
  value: string;
  onChange: (next: string) => void;
  placeholder?: string;
  ariaLabel: string;
  className?: string;
}

/**
 * PaneDeck thin adapter over HeroUI v3 SearchField (zero native search cancel chrome).
 */
export function SearchInput({
  value,
  onChange,
  placeholder,
  ariaLabel,
  className = "",
}: SearchInputProps) {
  return (
    <SearchField
      value={value}
      onChange={onChange}
      aria-label={ariaLabel}
      className={`min-w-0 flex-1 ${className}`}
    >
      <SearchField.Group className="flex h-9 w-full items-center gap-2 rounded-[10px] bg-well px-3 text-ink transition-colors hover:bg-keycap-hover focus-within:bg-bay focus-within:ring-1 focus-within:ring-signal/70">
        <SearchField.SearchIcon className="shrink-0 text-ink-3">
          <Search className="h-3.5 w-3.5" />
        </SearchField.SearchIcon>
        <SearchField.Input
          placeholder={placeholder}
          className="h-full min-w-0 flex-1 bg-transparent text-[12.5px] text-ink placeholder:text-ink-4 outline-none"
        />
        {value.length > 0 && (
          <SearchField.ClearButton className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-ink-3 hover:bg-well hover:text-ink">
            <X className="h-3 w-3" />
          </SearchField.ClearButton>
        )}
      </SearchField.Group>
    </SearchField>
  );
}
