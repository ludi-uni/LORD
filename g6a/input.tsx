// Adapted from shadcn/ui Input (MIT), https://ui.shadcn.com/r/styles/new-york-v4/input.json
import * as React from 'react';export function Input({className='',...props}:React.ComponentProps<'input'>){return <input data-slot="input" className={'w-full min-w-0 rounded-md border bg-transparent px-3 py-2 focus-visible:outline-2 '+className} {...props}/>}
