import { ChevronRight, ExternalLink, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { cn } from "~/lib/utils";

interface SectionHeadingProps {
  title: ReactNode;
  icon?: LucideIcon;
  description?: ReactNode;
  /** Where the full list lives: the title itself becomes the link. */
  href?: string;
  /** Arbitrary right-side content. */
  action?: ReactNode;
  className?: string;
}

export function SectionHeading({
  title,
  icon: Icon,
  description,
  href,
  action,
  className,
}: SectionHeadingProps) {
  const external = href ? /^https?:\/\//.test(href) : false;
  const More = external ? ExternalLink : ChevronRight;
  const label = (
    <>
      {Icon && <Icon className="h-5 w-5 shrink-0" aria-hidden="true" />}
      {title}
    </>
  );
  return (
    <div className={cn("mb-4 flex items-center justify-between gap-4", className)}>
      <div className="min-w-0">
        {/* The icon takes the title's colour, so the two read as one label. */}
        <h2 className="text-lg font-bold tracking-tight text-zinc-900">
          {href ? (
            <Link
              to={href}
              {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
              className="group inline-flex items-center gap-2 rounded-sm hover:text-brand-700"
            >
              {label}
              <More
                className={cn("-ml-1 shrink-0 text-zinc-400 group-hover:text-brand-700", external ? "ml-0 h-3.5 w-3.5" : "h-4 w-4")}
                aria-hidden="true"
              />
            </Link>
          ) : (
            <span className="flex items-center gap-2">{label}</span>
          )}
        </h2>
        {description && (
          <p className="mt-0.5 text-sm text-zinc-500">{description}</p>
        )}
      </div>
      {action}
    </div>
  );
}
