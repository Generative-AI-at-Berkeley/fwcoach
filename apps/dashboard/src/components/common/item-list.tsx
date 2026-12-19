import styles from './item-list.module.css';

/**
 * Several items in one table cell, like departments or tools. A line breaks
 * only between items, never inside one, so "syn-1-dept-3 1" or "Cursor IDE"
 * never splits across two lines.
 */
export function ItemList({ items, className }: { items: readonly string[]; className?: string }) {
  return (
    <ul className={className ? `${styles.items} ${className}` : styles.items}>
      {items.map((item, i) => (
        <li key={`${String(i)}:${item}`}>{item}</li>
      ))}
    </ul>
  );
}
